// End-to-end test with two accounts against real IMAP servers and a local SMTP capture server.
// Runs only when MAIL_E2E=1. Expects two local Dovecot instances (see README, "Test"):
//   :1993 iCloud-like folders  (tester@icloud.com / secret)   Sent Messages, Drafts, Archive, Deleted Messages, Junk
//   :1994 Gmail-like folders   (tester@gmail.com  / secret2)  [Gmail]/Sent Mail, Drafts, All Mail, Trash, Spam
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMTPServer } from "smtp-server";
import { ImapFlow } from "imapflow";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const skip = process.env.MAIL_E2E !== "1" && "set MAIL_E2E=1 to run";
const ICLOUD = { user: "tester@icloud.com", pass: "secret", port: 1993, smtp: 2587 };
const GMAIL = { user: "tester@gmail.com", pass: "secret2", port: 1994, smtp: 2588 };

let client, dir;
const smtpServers = [];
const delivered = [];

const imap = (acc) =>
  new ImapFlow({ host: "127.0.0.1", port: acc.port, secure: true, auth: { user: acc.user, pass: acc.pass }, logger: false, tls: { rejectUnauthorized: false } });

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  if (res.isError) throw new Error(text);
  return JSON.parse(text);
}

function seedMessage({ from, subject, id, body, attachment }) {
  const lines = [`From: ${from}`, "To: tester", `Subject: ${subject}`, `Message-ID: <${id}>`, "Date: Mon, 30 Nov 2026 10:00:00 +0100", "MIME-Version: 1.0"];
  if (!attachment) return [...lines, "Content-Type: text/plain; charset=utf-8", "", body, ""].join("\r\n");
  return [
    ...lines,
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    "--b",
    `Content-Type: text/csv; name="${attachment.name}"`,
    `Content-Disposition: attachment; filename="${attachment.name}"`,
    "",
    attachment.content,
    "--b--",
    "",
  ].join("\r\n");
}

async function resetAndSeed(acc, message) {
  const c = imap(acc);
  await c.connect();
  for (const f of await c.list()) {
    if (f.flags.has("\\Noselect")) continue; // e.g. the "[Gmail]" parent folder
    await c.mailboxOpen(f.path);
    await c.messageDelete("1:*").catch(() => {});
  }
  await c.append("INBOX", message, []);
  await c.logout();
}

function startSmtp(acc) {
  const server = new SMTPServer({
    onAuth(auth, _s, cb) {
      auth.username === acc.user && auth.password === acc.pass ? cb(null, { user: acc.user }) : cb(new Error("bad auth"));
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on("data", (d) => chunks.push(d));
      stream.on("end", () => {
        delivered.push({ via: acc.user, from: session.envelope.mailFrom.address, to: session.envelope.rcptTo.map((r) => r.address), secure: session.secure, raw: Buffer.concat(chunks).toString() });
        cb();
      });
    },
  });
  smtpServers.push(server);
  return new Promise((r) => server.listen(acc.smtp, "127.0.0.1", r));
}

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), "mail-mcp-"));
  await resetAndSeed(ICLOUD, seedMessage({ from: "Anna <anna@example.com>", subject: "Preventivo cucina", id: "seed-1@example.com", body: "Ciao, in allegato il preventivo.", attachment: { name: "prev.csv", content: "voce,prezzo\r\npiano,1200" } }));
  await resetAndSeed(GMAIL, seedMessage({ from: "Marco <marco@example.com>", subject: "Cena venerdì", id: "seed-2@example.com", body: "Ci sei venerdì?" }));
  await startSmtp(ICLOUD);
  await startSmtp(GMAIL);

  const endpoint = (acc) => ({ imap: { host: "127.0.0.1", port: acc.port }, smtp: { host: "127.0.0.1", port: acc.smtp } });
  client = new Client({ name: "e2e", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        PATH: process.env.PATH,
        MAIL_ACCOUNTS: JSON.stringify([
          { user: ICLOUD.user, ...endpoint(ICLOUD), allowedRecipients: "@example.com" },
          { user: GMAIL.user, from: "Tester <tester@gmail.com>", ...endpoint(GMAIL) },
        ]),
        MAIL_PASSWORD_ICLOUD: ICLOUD.pass,
        MAIL_PASSWORD_GMAIL: GMAIL.pass,
        MAIL_TLS_REJECT_UNAUTHORIZED: "0",
        MAIL_DOWNLOAD_DIR: dir,
      },
    }),
  );
});

after(async () => {
  await client?.close();
  for (const s of smtpServers) s.close();
});

test("tools and accounts", { skip }, async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "list_accounts", "list_folders", "move_messages", "read_message", "save_attachment", "save_draft", "search_messages", "send_email", "set_flags",
  ]);
  const accounts = await call("list_accounts");
  assert.deepEqual(accounts.map((a) => [a.name, a.provider]), [["icloud", "icloud"], ["gmail", "gmail"]]);
});

test("search without account covers both inboxes", { skip }, async () => {
  const res = await call("search_messages", { unseen: true });
  assert.deepEqual(res.map((r) => [r.account, r.total, r.messages[0].subject]), [
    ["icloud", 1, "Preventivo cucina"],
    ["gmail", 1, "Cena venerdì"],
  ]);
  const folders = await call("list_folders");
  assert.ok(folders[1].folders.some((f) => f.path === "[Gmail]/All Mail" && f.specialUse === "\\All"));
  // Real Gmail lists a non-selectable "[Gmail]" parent; it must not break the listing.
  assert.ok(folders[1].folders.some((f) => f.path === "[Gmail]"), "the [Gmail] parent folder is listed");
});

test("actions on one message require an account", { skip }, async () => {
  await assert.rejects(call("read_message", { uid: 1 }), /account/);
  await assert.rejects(call("read_message", { account: "outlook", uid: 1 }), /Unknown account "outlook"/);
  await assert.rejects(call("search_messages", { account: "icloud", gmailQuery: "has:attachment" }), /only works on Gmail/);
});

test("iCloud: read, attachment, flags", { skip }, async () => {
  const { messages } = await call("search_messages", { account: "icloud", from: "anna" });
  const uid = messages[0].uid;
  const msg = await call("read_message", { account: "icloud", uid });
  assert.match(msg.body, /in allegato il preventivo/);
  assert.ok(!msg.flags.includes("\\Seen"), "reading must not mark as seen");
  const att = await call("save_attachment", { account: "icloud", uid, index: 0 });
  assert.match(att.text, /piano,1200/);
  assert.match(await readFile(att.path, "utf8"), /voce,prezzo/);
  await call("set_flags", { account: "icloud", uids: [uid], seen: true, flagged: true });
  const flagged = await call("search_messages", { account: "icloud", flagged: true });
  assert.ok(flagged.messages[0].flags.includes("\\Seen"));
});

test("iCloud: threaded reply over STARTTLS, copy appended to Sent Messages", { skip }, async () => {
  const { messages } = await call("search_messages", { account: "icloud", subject: "Preventivo" });
  const filePath = join(dir, "nota.txt");
  await writeFile(filePath, "allegato di prova");
  const r = await call("send_email", { account: "icloud", text: "Grazie Anna!", replyTo: { folder: "INBOX", uid: messages[0].uid }, attachments: [filePath] });
  assert.equal(r.subject, "Re: Preventivo cucina");
  assert.equal(r.savedToSent, "Sent Messages");

  const mail = delivered.at(-1);
  assert.equal(mail.via, ICLOUD.user);
  assert.deepEqual(mail.to, ["anna@example.com"]);
  assert.equal(mail.secure, true, "SMTP session must be upgraded to TLS");
  assert.match(mail.raw, /In-Reply-To: <seed-1@example.com>/);
  assert.match(mail.raw, /filename=nota.txt/);

  const sent = await call("search_messages", { account: "icloud", folder: "sent" });
  assert.equal(sent.folder, "Sent Messages");
  assert.equal(sent.messages[0].subject, "Re: Preventivo cucina");
  assert.ok((await call("read_message", { account: "icloud", uid: messages[0].uid })).flags.includes("\\Answered"));
});

test("Gmail: reply goes out via Gmail SMTP and is NOT appended (Gmail does that itself)", { skip }, async () => {
  const { messages } = await call("search_messages", { account: "gmail", subject: "Cena" });
  const r = await call("send_email", { account: "gmail", text: "Sì, ci sono!", replyTo: { folder: "INBOX", uid: messages[0].uid } });
  assert.equal(r.subject, "Re: Cena venerdì");
  assert.match(r.savedToSent, /Gmail automatically/);
  const mail = delivered.at(-1);
  assert.equal(mail.via, GMAIL.user);
  assert.match(mail.raw, /From: Tester <tester@gmail.com>/);
  assert.match(mail.raw, /In-Reply-To: <seed-2@example.com>/);
  assert.equal((await call("search_messages", { account: "gmail", folder: "sent" })).total, 0, "no duplicate copy");
});

test("per-account allow-list", { skip }, async () => {
  const n = delivered.length;
  await assert.rejects(call("send_email", { account: "icloud", to: ["x@evil.com"], subject: "no", text: "no" }), /not allowed/);
  assert.equal(delivered.length, n);
  await call("send_email", { account: "gmail", to: ["x@other.org"], subject: "ok", text: "ok" });
  assert.equal(delivered.length, n + 1);
});

test("drafts and folder aliases on both providers", { skip }, async () => {
  assert.equal((await call("save_draft", { account: "icloud", to: ["anna@example.com"], subject: "Bozza", text: "da rivedere" })).savedTo, "Drafts");
  assert.equal((await call("save_draft", { account: "gmail", to: ["marco@example.com"], subject: "Bozza", text: "da rivedere" })).savedTo, "[Gmail]/Drafts");

  const ic = await call("search_messages", { account: "icloud" });
  assert.equal((await call("move_messages", { account: "icloud", uids: [ic.messages[0].uid], destination: "archive" })).to, "Archive");
  const gm = await call("search_messages", { account: "gmail" });
  assert.equal((await call("move_messages", { account: "gmail", uids: [gm.messages[0].uid], destination: "archive" })).to, "[Gmail]/All Mail");
  assert.equal((await call("search_messages", { account: "gmail" })).total, 0);
  const trash = await call("search_messages", { account: "gmail", folder: "trash" });
  assert.equal(trash.folder, "[Gmail]/Trash");
  await assert.rejects(call("search_messages", { account: "gmail", folder: "Nope" }), /not found.*\[Gmail\]\/All Mail/);
});
