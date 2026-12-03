import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ImapFlow, type FetchMessageObject, type ListResponse, type SearchObject } from "imapflow";
import { simpleParser, type ParsedMail, type AddressObject } from "mailparser";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type Mail from "nodemailer/lib/mailer/index.js";
import { disallowedRecipients, type AccountConfig } from "./config.js";

/** Provider-independent folder names, resolved through IMAP SPECIAL-USE (RFC 6154). */
const FOLDER_ALIASES: Record<string, string[]> = {
  sent: ["\\Sent"],
  drafts: ["\\Drafts"],
  trash: ["\\Trash"],
  junk: ["\\Junk"],
  spam: ["\\Junk"],
  // Gmail has no \Archive: moving to All Mail removes the Inbox label, which is Gmail's "archive".
  archive: ["\\Archive", "\\All"],
  all: ["\\All"],
};

const FALLBACK_NAMES: Record<string, string[]> = {
  "\\Sent": ["Sent Messages", "Sent", "Sent Items", "[Gmail]/Sent Mail"],
  "\\Drafts": ["Drafts", "[Gmail]/Drafts"],
};

export interface SearchParams {
  folder: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unseen?: boolean;
  flagged?: boolean;
  gmailQuery?: string;
  limit: number;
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

export class MailClient {
  constructor(
    readonly account: AccountConfig,
    private readonly downloadDir: string,
  ) {}

  get name() {
    return this.account.name;
  }

  /** Opens a fresh IMAP connection for one operation and always logs out afterwards. */
  private async withImap<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = new ImapFlow({
      host: this.account.imap.host,
      port: this.account.imap.port,
      secure: this.account.imap.secure,
      auth: { user: this.account.imapUser, pass: this.account.password },
      logger: false,
      tls: { rejectUnauthorized: this.account.tlsRejectUnauthorized },
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  /** Maps "INBOX", an exact path, or an alias like "sent"/"trash"/"archive" to a real folder path. */
  private async resolveFolder(client: ImapFlow, folder: string, folders?: ListResponse[]): Promise<string> {
    if (folder.toUpperCase() === "INBOX") return "INBOX";
    const all = folders ?? (await client.list());
    if (all.some((f) => f.path === folder)) return folder;
    const uses = FOLDER_ALIASES[folder.toLowerCase()];
    for (const use of uses ?? []) {
      const hit = all.find((f) => f.specialUse === use) ?? all.find((f) => FALLBACK_NAMES[use]?.includes(f.path));
      if (hit) return hit.path;
    }
    const insensitive = all.find((f) => f.path.toLowerCase() === folder.toLowerCase());
    if (insensitive) return insensitive.path;
    throw new Error(
      `Folder "${folder}" not found in account "${this.name}". Available: ${all.map((f) => f.path).join(", ")}` +
        (uses ? "" : `. Aliases: ${Object.keys(FOLDER_ALIASES).join(", ")}`),
    );
  }

  private async specialFolder(client: ImapFlow, alias: "sent" | "drafts", override?: string): Promise<string> {
    return override ?? this.resolveFolder(client, alias);
  }

  private async withFolder<T>(folder: string, readOnly: boolean, fn: (client: ImapFlow, path: string) => Promise<T>): Promise<T> {
    return this.withImap(async (client) => {
      const path = await this.resolveFolder(client, folder);
      const lock = await client.getMailboxLock(path, { readOnly });
      try {
        return await fn(client, path);
      } finally {
        lock.release();
      }
    });
  }

  /** Logs in to IMAP and SMTP without changing anything. Used by `--check` and the setup script. */
  async verify(): Promise<{ imap: string | null; smtp: string | null }> {
    const result: { imap: string | null; smtp: string | null } = { imap: null, smtp: null };
    try {
      await this.withImap(async () => undefined);
    } catch (err) {
      result.imap = describeLoginError(err);
    }
    const transport = nodemailer.createTransport({
      host: this.account.smtp.host,
      port: this.account.smtp.port,
      secure: this.account.smtp.secure,
      requireTLS: !this.account.smtp.secure,
      auth: { user: this.account.user, pass: this.account.password },
      tls: { rejectUnauthorized: this.account.tlsRejectUnauthorized },
      connectionTimeout: 15_000,
    });
    try {
      await transport.verify();
    } catch (err) {
      result.smtp = describeLoginError(err);
    } finally {
      transport.close();
    }
    return result;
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

  async search(params: SearchParams) {
    if (params.gmailQuery && this.account.provider !== "gmail") {
      throw new Error(`gmailQuery only works on Gmail accounts; "${this.name}" is ${this.account.provider}`);
    }
    return this.withFolder(params.folder, true, async (client, path) => {
      const query: SearchObject = {};
      if (params.from) query.from = params.from;
      if (params.to) query.to = params.to;
      if (params.subject) query.subject = params.subject;
      if (params.text) query.text = params.text;
      if (params.since) query.since = new Date(params.since);
      if (params.before) query.before = new Date(params.before);
      if (params.unseen !== undefined) query.seen = !params.unseen;
      if (params.flagged !== undefined) query.flagged = params.flagged;
      if (params.gmailQuery) query.gmraw = params.gmailQuery;
      if (Object.keys(query).length === 0) query.all = true;

      const found = (await client.search(query, { uid: true })) || [];
      const uids = found.sort((a, b) => b - a).slice(0, params.limit);
      const messages: ReturnType<typeof summarize>[] = [];
      if (uids.length) {
        for await (const msg of client.fetch(uids, { uid: true, envelope: true, flags: true, size: true, internalDate: true }, { uid: true })) {
          messages.push(summarize(msg));
        }
        messages.sort((a, b) => b.uid - a.uid);
      }
      return { account: this.name, folder: path, total: found.length, messages };
    });
  }

  private async fetchParsed(client: ImapFlow, uid: number): Promise<{ parsed: ParsedMail; flags: string[] }> {
    // imapflow fetches BODY.PEEK[], so reading does not mark the message as seen.
    const msg = await client.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true });
    if (!msg || !msg.source) throw new Error(`Message UID ${uid} not found in account "${this.name}"`);
    return { parsed: await simpleParser(msg.source), flags: [...(msg.flags ?? [])] };
  }

  async read(params: { folder: string; uid: number; markAsRead: boolean; maxChars: number }) {
    const { parsed, flags, path } = await this.withFolder(params.folder, !params.markAsRead, async (client, path) => {
      const res = await this.fetchParsed(client, params.uid);
      if (params.markAsRead) await client.messageFlagsAdd(String(params.uid), ["\\Seen"], { uid: true });
      return { ...res, path };
    });
    let body = parsed.text?.trim() || (parsed.html ? htmlToText(parsed.html) : "");
    const truncated = body.length > params.maxChars;
    if (truncated) body = body.slice(0, params.maxChars);
    return {
      account: this.name,
      folder: path,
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
    await mkdir(this.downloadDir, { recursive: true });
    const safeName = basename(att.filename || `attachment-${params.index}`).replace(/[^\w.\- ]+/g, "_") || "attachment";
    const path = join(this.downloadDir, `${this.name}-${params.uid}-${safeName}`);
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
    return this.withFolder(params.folder, false, async (client, path) => {
      const range = params.uids.join(",");
      const ops: Array<[boolean | undefined, string]> = [
        [params.seen, "\\Seen"],
        [params.flagged, "\\Flagged"],
      ];
      for (const [value, flag] of ops) {
        if (value === true) await client.messageFlagsAdd(range, [flag], { uid: true });
        if (value === false) await client.messageFlagsRemove(range, [flag], { uid: true });
      }
      return { account: this.name, folder: path, uids: params.uids, updated: true };
    });
  }

  async move(params: { folder: string; uids: number[]; destination: string }) {
    this.assertWritable();
    return this.withFolder(params.folder, false, async (client, path) => {
      const destination = await this.resolveFolder(client, params.destination);
      if (destination === path) throw new Error(`Messages are already in "${path}"`);
      const res = await client.messageMove(params.uids.join(","), destination, { uid: true });
      return {
        account: this.name,
        from: path,
        to: destination,
        moved: params.uids.length,
        uidMap: res && res.uidMap ? Object.fromEntries(res.uidMap) : {},
      };
    });
  }

  private async buildMessage(params: ComposeParams): Promise<Mail.Options> {
    const message: Mail.Options = {
      from: this.account.from,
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
        message.to = addrText(original.replyTo ?? original.from) ?? undefined;
      }
    }
    for (const p of params.attachments ?? []) {
      await readFile(p).catch(() => {
        throw new Error(`Attachment not readable: ${p}`);
      });
    }
    return message;
  }

  async send(params: ComposeParams & { saveToSent: boolean }) {
    this.assertWritable();
    const message = await this.buildMessage(params);
    const recipients = [message.to, message.cc, message.bcc].flatMap(listOf);
    if (recipients.length === 0) throw new Error("No recipients");
    const blocked = disallowedRecipients(this.account.allowedRecipients, recipients);
    if (blocked.length) throw new Error(`Recipients not allowed for account "${this.name}": ${blocked.join(", ")}`);

    const transport = nodemailer.createTransport({
      host: this.account.smtp.host,
      port: this.account.smtp.port,
      secure: this.account.smtp.secure,
      requireTLS: !this.account.smtp.secure,
      auth: { user: this.account.user, pass: this.account.password },
      tls: { rejectUnauthorized: this.account.tlsRejectUnauthorized },
    });
    const raw = await new MailComposer({ ...message }).compile().build();
    let info;
    try {
      info = await transport.sendMail({ envelope: { from: this.account.user, to: recipients }, raw });
    } finally {
      transport.close();
    }

    let savedToSent: string | null = null;
    let saveToSentError: string | null = null;
    if (params.saveToSent && this.account.saveSentCopy) {
      try {
        savedToSent = await this.withImap(async (client) => {
          const sent = await this.specialFolder(client, "sent", this.account.sentFolder);
          await client.append(sent, raw, ["\\Seen"]);
          return sent;
        });
      } catch (err) {
        saveToSentError = (err as Error).message;
      }
    } else if (!this.account.saveSentCopy) {
      savedToSent = `(stored by ${this.account.provider === "gmail" ? "Gmail" : "the server"} automatically)`;
    }
    if (params.replyTo) {
      await this.withFolder(params.replyTo.folder, false, (client) =>
        client.messageFlagsAdd(String(params.replyTo!.uid), ["\\Answered"], { uid: true }),
      ).catch(() => undefined);
    }
    return {
      account: this.name,
      sent: true,
      from: this.account.from,
      messageId: info.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
      subject: message.subject,
      savedToSent,
      saveToSentError,
    };
  }

  async saveDraft(params: ComposeParams) {
    this.assertWritable();
    const message = await this.buildMessage(params);
    const raw = await new MailComposer({ ...message }).compile().build();
    return this.withImap(async (client) => {
      const drafts = await this.specialFolder(client, "drafts", this.account.draftsFolder);
      const res = await client.append(drafts, raw, ["\\Draft", "\\Seen"]);
      return { account: this.name, savedTo: drafts, uid: res ? res.uid ?? null : null, subject: message.subject };
    });
  }

  private assertWritable() {
    if (this.account.readOnly) throw new Error(`Account "${this.name}" is read-only`);
  }
}

function describeLoginError(err: unknown): string {
  const e = err as { message?: string; code?: string; authenticationFailed?: boolean; responseText?: string; response?: string };
  if (e.authenticationFailed || e.code === "EAUTH" || /auth|credential|password|login/i.test(`${e.responseText ?? ""} ${e.response ?? ""}`)) {
    return "authentication failed (wrong address or app password)";
  }
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "ESOCKET", "ETIMEOUT", "EDNS", "ECONNECTION"].includes(e.code ?? "")) {
    return `cannot reach the server (${e.code})`;
  }
  return e.responseText || e.response || e.message || String(err);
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
