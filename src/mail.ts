import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ImapFlow, type FetchMessageObject, type ListResponse, type SearchObject } from "imapflow";
import { simpleParser, type ParsedMail, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type Mail from "nodemailer/lib/mailer/index.js";
import { disallowedRecipients, type MailConfig } from "./config.js";

export class MailClient {
  constructor(private readonly config: MailConfig) {}

  /** Opens a fresh IMAP connection for one operation and always logs out afterwards. */
  private async withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = new ImapFlow({
      host: this.config.imap.host,
      port: this.config.imap.port,
      secure: this.config.imap.secure,
      auth: { user: this.config.imapUser, pass: this.config.password },
      logger: false,
      tls: { rejectUnauthorized: this.config.tlsRejectUnauthorized },
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  private async withFolder<T>(folder: string, readOnly: boolean, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    return this.withImap(async (client) => {
      const lock = await client.getMailboxLock(folder, { readOnly });
      try {
        return await fn(client);
      } finally {
        lock.release();
      }
    });
  }

  async listFolders() {
    return this.withImap(async (client) => {
      const folders: ListResponse[] = await client.list({ statusQuery: { messages: true, unseen: true } });
      return folders.map((f) => ({
        path: f.path,
        specialUse: f.specialUse ?? null,
        messages: f.status?.messages ?? null,
        unseen: f.status?.unseen ?? null,
      }));
    });
  }

  async search(params: {
    folder: string;
    from?: string;
    to?: string;
    subject?: string;
    text?: string;
    since?: string;
    before?: string;
    unseen?: boolean;
    flagged?: boolean;
    limit: number;
  }) {
    return this.withFolder(params.folder, true, async (client) => {
      const query: SearchObject = {};
      if (params.from) query.from = params.from;
      if (params.to) query.to = params.to;
      if (params.subject) query.subject = params.subject;
      if (params.text) query.text = params.text;
      if (params.since) query.since = new Date(params.since);
      if (params.before) query.before = new Date(params.before);
      if (params.unseen !== undefined) query.seen = !params.unseen;
      if (params.flagged !== undefined) query.flagged = params.flagged;
      if (Object.keys(query).length === 0) query.all = true;

      const found = (await client.search(query, { uid: true })) || [];
      const uids = found.sort((a, b) => b - a).slice(0, params.limit);
      if (uids.length === 0) return { folder: params.folder, total: 0, messages: [] };

      const messages: ReturnType<typeof summarize>[] = [];
      for await (const msg of client.fetch(uids, { uid: true, envelope: true, flags: true, size: true, internalDate: true }, { uid: true })) {
        messages.push(summarize(msg));
      }
      messages.sort((a, b) => b.uid - a.uid);
      return { folder: params.folder, total: found.length, messages };
    });
  }

  private async fetchParsed(client: ImapFlow, uid: number): Promise<{ parsed: ParsedMail; flags: string[] }> {
    // imapflow fetches BODY.PEEK[], so reading does not mark the message as seen.
    const msg = await client.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
    if (!msg || !msg.source) throw new Error(`Message UID ${uid} not found`);
    return { parsed: await simpleParser(msg.source), flags: [...(msg.flags ?? [])] };
  }

  async read(params: { folder: string; uid: number; markAsRead: boolean; maxChars: number }) {
    const result = await this.withFolder(params.folder, !params.markAsRead, async (client) => {
      const { parsed, flags } = await this.fetchParsed(client, params.uid);
      if (params.markAsRead) await client.messageFlagsAdd(String(params.uid), ["\\Seen"], { uid: true });
      return { parsed, flags };
    });
    const { parsed, flags } = result;
    let body = parsed.text?.trim() || (parsed.html ? htmlToText(parsed.html) : "");
    const truncated = body.length > params.maxChars;
    if (truncated) body = body.slice(0, params.maxChars);
    return {
      folder: params.folder,
      uid: params.uid,
      messageId: parsed.messageId ?? null,
      date: parsed.date?.toISOString() ?? null,
      from: addrText(parsed.from),
      to: addrText(parsed.to),
      cc: addrText(parsed.cc),
      replyTo: addrText(parsed.replyTo),
      subject: parsed.subject ?? "",
      flags,
      attachments: parsed.attachments.map((a, index) => ({
        index,
        filename: a.filename ?? `attachment-${index}`,
        contentType: a.contentType,
        size: a.size,
      })),
      body,
      truncated,
    };
  }

  async saveAttachment(params: { folder: string; uid: number; index: number }) {
    const parsed = await this.withFolder(params.folder, true, async (client) => (await this.fetchParsed(client, params.uid)).parsed);
    const att = parsed.attachments[params.index];
    if (!att) throw new Error(`Message UID ${params.uid} has no attachment at index ${params.index}`);
    await mkdir(this.config.downloadDir, { recursive: true });
    const safeName = basename(att.filename || `attachment-${params.index}`).replace(/[^\w.\- ]+/g, "_") || "attachment";
    const path = join(this.config.downloadDir, `${params.uid}-${safeName}`);
    await writeFile(path, att.content);
    const isText = /^text\/|json|xml|csv/.test(att.contentType) && att.size <= 200_000;
    return {
      path,
      filename: att.filename ?? safeName,
      contentType: att.contentType,
      size: att.size,
      text: isText ? att.content.toString("utf8") : undefined,
    };
  }

  async setFlags(params: { folder: string; uids: number[]; seen?: boolean; flagged?: boolean }) {
    this.assertWritable();
    return this.withFolder(params.folder, false, async (client) => {
      const range = params.uids.join(",");
      const ops: Array<[boolean | undefined, string]> = [
        [params.seen, "\\Seen"],
        [params.flagged, "\\Flagged"],
      ];
      for (const [value, flag] of ops) {
        if (value === true) await client.messageFlagsAdd(range, [flag], { uid: true });
        if (value === false) await client.messageFlagsRemove(range, [flag], { uid: true });
      }
      return { folder: params.folder, uids: params.uids, updated: true };
    });
  }

  async move(params: { folder: string; uids: number[]; destination: string }) {
    this.assertWritable();
    return this.withFolder(params.folder, false, async (client) => {
      const res = await client.messageMove(params.uids.join(","), params.destination, { uid: true });
      return { from: params.folder, to: params.destination, moved: params.uids.length, uidMap: res ? Object.fromEntries(res.uidMap ?? []) : {} };
    });
  }

  private async findSpecialFolder(client: ImapFlow, use: "\\Sent" | "\\Drafts", override?: string): Promise<string> {
    if (override) return override;
    const folders = await client.list();
    const hit = folders.find((f) => f.specialUse === use);
    if (hit) return hit.path;
    const names = use === "\\Sent" ? ["Sent Messages", "Sent", "Sent Items"] : ["Drafts"];
    const byName = folders.find((f) => names.includes(f.path));
    if (byName) return byName.path;
    throw new Error(`Could not find the ${use} folder; set MAIL_${use === "\\Sent" ? "SENT" : "DRAFTS"}_FOLDER`);
  }

  private async buildMessage(params: ComposeParams): Promise<Mail.Options> {
    const message: Mail.Options = {
      from: this.config.from,
      to: params.to,
      cc: params.cc,
      bcc: params.bcc,
      subject: params.subject,
      text: params.text,
      html: params.html,
      attachments: params.attachments?.map((p) => ({ path: p, filename: basename(p) })),
    };
    if (params.replyTo) {
      const original = await this.withFolder(params.replyTo.folder, true, async (client) => (await this.fetchParsed(client, params.replyTo!.uid)).parsed);
      if (original.messageId) {
        const refs = Array.isArray(original.references) ? original.references : original.references ? [original.references] : [];
        message.inReplyTo = original.messageId;
        message.references = [...refs, original.messageId];
      }
      if (!message.subject) {
        const s = original.subject ?? "";
        message.subject = /^re:/i.test(s) ? s : `Re: ${s}`;
      }
      if (!params.to?.length) {
        const replyTarget = original.replyTo ?? original.from;
        message.to = addrText(replyTarget) ?? undefined;
      }
    }
    for (const p of params.attachments ?? []) await readFile(p).catch(() => { throw new Error(`Attachment not readable: ${p}`); });
    return message;
  }

  async send(params: ComposeParams & { saveToSent: boolean }) {
    this.assertWritable();
    const message = await this.buildMessage(params);
    const recipients = [message.to, message.cc, message.bcc].flatMap(listOf);
    if (recipients.length === 0) throw new Error("No recipients");
    const blocked = disallowedRecipients(this.config, recipients);
    if (blocked.length) throw new Error(`Recipients not allowed by MAIL_ALLOWED_RECIPIENTS: ${blocked.join(", ")}`);

    const transport = nodemailer.createTransport({
      host: this.config.smtp.host,
      port: this.config.smtp.port,
      secure: this.config.smtp.secure,
      requireTLS: !this.config.smtp.secure,
      auth: { user: this.config.user, pass: this.config.password },
      tls: { rejectUnauthorized: this.config.tlsRejectUnauthorized },
    });
    const raw = await new MailComposer({ ...message }).compile().build();
    const info = await transport.sendMail({ envelope: { from: this.config.user, to: recipients }, raw });
    transport.close();

    let savedTo: string | null = null;
    let saveError: string | null = null;
    if (params.saveToSent) {
      try {
        savedTo = await this.withImap(async (client) => {
          const sent = await this.findSpecialFolder(client, "\\Sent", this.config.sentFolder);
          await client.append(sent, raw, ["\\Seen"]);
          return sent;
        });
      } catch (err) {
        saveError = (err as Error).message;
      }
    }
    if (params.replyTo) {
      await this.withFolder(params.replyTo.folder, false, (client) =>
        client.messageFlagsAdd(String(params.replyTo!.uid), ["\\Answered"], { uid: true }),
      ).catch(() => undefined);
    }
    return {
      sent: true,
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
      subject: message.subject,
      savedToSent: savedTo,
      saveToSentError: saveError,
    };
  }

  async saveDraft(params: ComposeParams) {
    this.assertWritable();
    const message = await this.buildMessage(params);
    const raw = await new MailComposer({ ...message }).compile().build();
    return this.withImap(async (client) => {
      const drafts = await this.findSpecialFolder(client, "\\Drafts", this.config.draftsFolder);
      const res = await client.append(drafts, raw, ["\\Draft", "\\Seen"]);
      return { savedTo: drafts, uid: res ? res.uid ?? null : null, subject: message.subject };
    });
  }

  private assertWritable() {
    if (this.config.readOnly) throw new Error("mail-mcp is in read-only mode (MAIL_READ_ONLY=1)");
  }
}

export interface ComposeParams {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  html?: string;
  attachments?: string[];
  replyTo?: { folder: string; uid: number };
}

function listOf(v: unknown): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v.flatMap(listOf);
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  const addr = (v as { address?: string }).address;
  return addr ? [addr] : [];
}

function summarize(msg: FetchMessageObject) {
  const env = msg.envelope;
  const fmt = (list?: Array<{ name?: string; address?: string }>) =>
    (list ?? []).map((a) => (a.name ? `${a.name} <${a.address}>` : a.address ?? "")).join(", ");
  const date = env?.date ?? msg.internalDate;
  return {
    uid: msg.uid,
    date: date ? new Date(date).toISOString() : null,
    from: fmt(env?.from),
    to: fmt(env?.to),
    subject: env?.subject ?? "",
    flags: [...(msg.flags ?? [])],
    size: msg.size ?? null,
  };
}

function addrText(a: AddressObject | AddressObject[] | undefined): string | null {
  if (!a) return null;
  return (Array.isArray(a) ? a : [a]).map((x) => x.text).join(", ");
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
