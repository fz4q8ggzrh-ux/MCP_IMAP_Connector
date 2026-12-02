// End-to-end test against a real IMAP server and a local SMTP capture server.
// Runs only when MAIL_E2E_IMAP_PORT is set, e.g. with a local Dovecot:
//   MAIL_E2E_IMAP_PORT=1993 MAIL_E2E_USER=tester@icloud.com MAIL_E2E_PASSWORD=secret npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMTPServer } from "smtp-server";
import { ImapFlow } from "imapflow";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const port = process.env.MAIL_E2E_IMAP_PORT;
const user = process.env.MAIL_E2E_USER;
const pass = process.env.MAIL_E2E_PASSWORD;
const skip = !port && "set MAIL_E2E_IMAP_PORT to run";
const SMTP_PORT = 2587;

let smtp, client, dir;
const delivered = [];

const imap = () =>
  new ImapFlow({ host: "127.0.0.1", port: Number(port), secure: true, auth: { user, pass }, logger: false, tls: { rejectUnauthorized: false } });

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content[0].text;
  if (res.isError) throw new Error(text);
  return JSON.parse(text);
}

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), "mail-mcp-"));

  // Clean slate + seed INBOX with a message that has an attachment.
  const c = imap();
  await c.connect();
  for (const box of ["INBOX", "Sent Messages", "Drafts", "Archive"]) {
    await c.mailboxOpen(box);
    await c.messageDelete("1:*").catch(() => {});
  }
  const seed = [
    "From: Anna <anna@example.com>",
    "To: tester@icloud.com",
    "Subject: Preventivo cucina",
    "Message-ID: <seed-1@example.com>",
    "Date: Mon, 30 Nov 2026 10:00:00 +0100",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Ciao, in allegato il preventivo.",
    "--b",
    'Content-Type: text/csv; name="prev.csv"',
    'Content-Disposition: attachment; filename="prev.csv"',
    "",
    "voce,prezzo",
    "piano,1200",
    "--b--",
    "",
  ].join("\r\n");
  await c.append("INBOX", seed, []);
  await c.logout();

  // SMTP server with STARTTLS (self-signed) + AUTH, like smtp.mail.me.com:587.
  smtp = new SMTPServer({
    authOptional: false,
    onAuth(auth, _s, cb) {
      auth.username === user && auth.password === pass ? cb(null, { user }) : cb(new Error("bad auth"));
    },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on("data", (d) => chunks.push(d));
      stream.on("end", () => {
        delivered.push({ to: session.envelope.rcptTo.map((r) => r.address), secure: session.secure, raw: Buffer.concat(chunks).toString() });
        cb();
      });
    },
  });
  await new Promise((r) => smtp.listen(SMTP_PORT, "127.0.0.1", r));

  client = new Client({ name: "e2e", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: {
        ...process.env,
        MAIL_USER: user,
        MAIL_PASSWORD: pass,
        MAIL_IMAP_HOST: "127.0.0.1",
        MAIL_IMAP_PORT: port,
        MAIL_SMTP_HOST: "127.0.0.1",
        MAIL_SMTP_PORT: String(SMTP_PORT),
        MAIL_TLS_REJECT_UNAUTHORIZED: "0",
        MAIL_DOWNLOAD_DIR: dir,
        MAIL_ALLOWED_RECIPIENTS: "@example.com",
      },
    }),
  );
});

after(async () => {
  await client?.close();
  smtp?.close();
});

test("tools are listed", { skip }, async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "list_folders", "move_messages", "read_message", "save_attachment", "save_draft", "search_messages", "send_email", "set_flags",
  ]);
});

test("list, search, read, attachment, flags", { skip }, async () => {
  const folders = await call("list_folders");
  assert.ok(folders.find((f) => f.path === "Sent Messages" && f.specialUse === "\\Sent"));

  const res = await call("search_messages", { from: "anna", unseen: true });
  assert.equal(res.total, 1);
  const { uid, subject } = res.messages[0];
  assert.equal(subject, "Preventivo cucina");

  const msg = await call("read_message", { uid });
  assert.match(msg.body, /in allegato il preventivo/);
  assert.equal(msg.attachments[0].filename, "prev.csv");
  assert.ok(!msg.flags.includes("\\Seen"), "reading must not mark as seen");

  const att = await call("save_attachment", { uid, index: 0 });
  assert.match(att.text, /piano,1200/);
  assert.match(await readFile(att.path, "utf8"), /voce,prezzo/);

  await call("set_flags", { uids: [uid], seen: true, flagged: true });
  const after = await call("search_messages", { flagged: true });
  assert.ok(after.messages[0].flags.includes("\\Seen"));
});

test("reply is sent over STARTTLS, threaded, and saved to Sent", { skip }, async () => {
  const { messages } = await call("search_messages", { subject: "Preventivo" });
  const filePath = join(dir, "nota.txt");
  await writeFile(filePath, "allegato di prova");

  const r = await call("send_email", { text: "Grazie Anna!", replyTo: { folder: "INBOX", uid: messages[0].uid }, attachments: [filePath] });
  assert.equal(r.subject, "Re: Preventivo cucina");
  assert.equal(r.savedToSent, "Sent Messages");

  const mail = delivered.at(-1);
  assert.deepEqual(mail.to, ["anna@example.com"]);
  assert.equal(mail.secure, true, "SMTP session must be upgraded to TLS");
  assert.match(mail.raw, /In-Reply-To: <seed-1@example.com>/);
  assert.match(mail.raw, /filename=nota.txt/);

  const sent = await call("search_messages", { folder: "Sent Messages" });
  assert.equal(sent.messages[0].subject, "Re: Preventivo cucina");
  const orig = await call("read_message", { uid: messages[0].uid });
  assert.ok(orig.flags.includes("\\Answered"));
});

test("allow-list blocks other recipients", { skip }, async () => {
  const before = delivered.length;
  await assert.rejects(call("send_email", { to: ["x@evil.com"], subject: "no", text: "no" }), /not allowed/);
  assert.equal(delivered.length, before);
});

test("draft and move", { skip }, async () => {
  const d = await call("save_draft", { to: ["anna@example.com"], subject: "Bozza", text: "da rivedere" });
  assert.equal(d.savedTo, "Drafts");
  const { messages } = await call("search_messages", { subject: "Preventivo" });
  await call("move_messages", { uids: [messages[0].uid], destination: "Archive" });
  assert.equal((await call("search_messages", { folder: "Archive" })).total, 1);
  assert.equal((await call("search_messages", { subject: "Preventivo" })).total, 0);
});
