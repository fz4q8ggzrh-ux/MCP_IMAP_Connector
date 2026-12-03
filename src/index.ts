#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { MailClient } from "./mail.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`mail-mcp: ${(err as Error).message}`);
  process.exit(1);
}

const clients = new Map(config.accounts.map((a) => [a.name, new MailClient(a, config.downloadDir)]));

// `mail-mcp --check`: try to log in to every account, print one line each, exit 0 only if all work.
if (process.argv.includes("--check")) {
  let allOk = true;
  for (const c of clients.values()) {
    const { imap, smtp } = await c.verify();
    const ok = !imap && !smtp;
    allOk &&= ok;
    console.log(
      ok
        ? `OK    ${c.name} (${c.account.user})`
        : `FAIL  ${c.name} (${c.account.user})${imap ? ` IMAP: ${imap}.` : ""}${smtp ? ` SMTP: ${smtp}.` : ""}`,
    );
  }
  process.exit(allOk ? 0 : 1);
}
const names = [...clients.keys()];
const multi = names.length > 1;
const describeAccounts = config.accounts.map((a) => `"${a.name}" (${a.user}${a.readOnly ? ", read-only" : ""})`).join(", ");

/** One account by name; when several are configured the caller must choose. */
function pick(account: string | undefined): MailClient {
  if (account === undefined) {
    if (!multi) return clients.get(names[0])!;
    throw new Error(`Several accounts are configured; pass "account": one of ${names.join(", ")}`);
  }
  const c = clients.get(account.toLowerCase());
  if (!c) throw new Error(`Unknown account "${account}". Configured: ${names.join(", ")}`);
  return c;
}

/** All accounts when none is named (used by read-only overview tools). */
function pickMany(account: string | undefined): MailClient[] {
  return account === undefined ? [...clients.values()] : [pick(account)];
}

async function eachAccount<T>(targets: MailClient[], fn: (c: MailClient) => Promise<T>) {
  const results = await Promise.allSettled(targets.map(fn));
  return results.map((r, i) =>
    r.status === "fulfilled" ? r.value : { account: targets[i].name, error: (r.reason as Error).message },
  );
}

const server = new McpServer({ name: "mail-mcp", version: "0.2.0" });

async function run(fn: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
  } catch (err) {
    return { isError: true, content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }] };
  }
}

const accountRequired = multi
  ? z.string().describe(`Account to use: ${describeAccounts}`)
  : z.string().optional().describe(`Account (only one configured: ${describeAccounts})`);
const accountOptional = z
  .string()
  .optional()
  .describe(`Account: ${describeAccounts}. Omit to cover all accounts.`);
const folder = z
  .string()
  .default("INBOX")
  .describe('Folder path as listed by list_folders, or an alias that works on every provider: "sent", "drafts", "trash", "junk", "archive", "all"');
const uid = z.number().int().positive().describe("Message UID (from search_messages; UIDs are per account and folder)");
const uids = z.array(z.number().int().positive()).min(1).describe("Message UIDs (from search_messages)");
const addresses = z.array(z.string()).describe('Addresses, e.g. "Name <a@b.com>" or "a@b.com"');

server.registerTool(
  "list_accounts",
  {
    title: "List mail accounts",
    description: "List the configured mail accounts (name, address, provider, sender identity, read-only).",
    annotations: { readOnlyHint: true },
  },
  () =>
    run(async () =>
      config.accounts.map((a) => ({ name: a.name, user: a.user, provider: a.provider, from: a.from, readOnly: a.readOnly })),
    ),
);

server.registerTool(
  "list_folders",
  {
    title: "List mail folders",
    description: "List IMAP folders with message and unread counts.",
    inputSchema: { account: accountOptional },
    annotations: { readOnlyHint: true },
  },
  ({ account }) =>
    run(async () => eachAccount(pickMany(account), async (c) => ({ account: c.name, folders: await c.listFolders() }))),
);

server.registerTool(
  "search_messages",
  {
    title: "Search messages",
    description:
      "Search a folder and return message summaries (uid, date, from, to, subject, flags), newest first. Filters are combined with AND; with no filters, returns the latest messages. Without an account, searches every account and returns one result block per account.",
    inputSchema: {
      account: accountOptional,
      folder,
      from: z.string().optional().describe("Substring of the sender"),
      to: z.string().optional().describe("Substring of a recipient"),
      subject: z.string().optional().describe("Substring of the subject"),
      text: z.string().optional().describe("Text anywhere in headers or body"),
      since: z.string().optional().describe("Only messages on/after this date (YYYY-MM-DD)"),
      before: z.string().optional().describe("Only messages before this date (YYYY-MM-DD)"),
      unseen: z.boolean().optional().describe("true = only unread, false = only read"),
      flagged: z.boolean().optional().describe("true = only flagged"),
      gmailQuery: z
        .string()
        .optional()
        .describe('Gmail accounts only: Gmail search syntax, e.g. "has:attachment larger:5M", "label:fatture newer_than:30d", "category:primary"'),
      limit: z.number().int().min(1).max(200).default(20).describe("Maximum messages per account"),
    },
    annotations: { readOnlyHint: true },
  },
  ({ account, ...args }) =>
    run(async () => {
      if (!multi || account !== undefined) return pick(account).search(args);
      let targets = pickMany(undefined);
      // A Gmail query across all accounts only makes sense for the Gmail ones.
      if (args.gmailQuery) targets = targets.filter((c) => c.account.provider === "gmail");
      if (targets.length === 0) throw new Error("gmailQuery needs a Gmail account, and none is configured");
      return eachAccount(targets, (c) => c.search(args));
    }),
);

server.registerTool(
  "read_message",
  {
    title: "Read a message",
    description: "Read one message: headers, plain-text body and the list of attachments. Does not mark it as read unless markAsRead is true.",
    inputSchema: {
      account: accountRequired,
      folder,
      uid,
      markAsRead: z.boolean().default(false),
      maxChars: z.number().int().min(500).max(200_000).default(20_000).describe("Truncate the body to this many characters"),
    },
    annotations: { readOnlyHint: true },
  },
  ({ account, ...args }) => run(() => pick(account).read(args)),
);

server.registerTool(
  "save_attachment",
  {
    title: "Save an attachment",
    description: `Save an attachment to ${config.downloadDir} and return its path. Small text attachments are also returned inline.`,
    inputSchema: { account: accountRequired, folder, uid, index: z.number().int().min(0).describe("Attachment index from read_message") },
  },
  ({ account, ...args }) => run(() => pick(account).saveAttachment(args)),
);

if (config.accounts.some((a) => !a.readOnly)) {
  server.registerTool(
    "set_flags",
    {
      title: "Mark read/unread or flagged",
      description: "Mark messages as read/unread and/or flagged/unflagged.",
      inputSchema: { account: accountRequired, folder, uids, seen: z.boolean().optional(), flagged: z.boolean().optional() },
      annotations: { idempotentHint: true },
    },
    ({ account, ...args }) => run(() => pick(account).setFlags(args)),
  );

  server.registerTool(
    "move_messages",
    {
      title: "Move messages",
      description:
        'Move messages to another folder in the same account. Use the aliases "archive", "trash" or "junk" so it works on both iCloud and Gmail.',
      inputSchema: { account: accountRequired, folder, uids, destination: z.string() },
      annotations: { destructiveHint: true },
    },
    ({ account, ...args }) => run(() => pick(account).move(args)),
  );

  const compose = {
    account: accountRequired,
    to: addresses.optional().describe("Recipients. May be omitted when replying (defaults to the original sender)."),
    cc: addresses.optional(),
    bcc: addresses.optional(),
    subject: z.string().optional().describe('Subject. When replying, defaults to "Re: <original subject>".'),
    text: z.string().describe("Plain-text body"),
    html: z.string().optional().describe("Optional HTML body"),
    attachments: z.array(z.string()).optional().describe("Absolute paths of local files to attach"),
    replyTo: z
      .object({ folder: z.string(), uid: z.number().int().positive() })
      .optional()
      .describe("Message being replied to, in the same account; keeps the reply in the thread"),
  };

  server.registerTool(
    "send_email",
    {
      title: "Send an email",
      description:
        "Send an email from the chosen account over SMTP and keep a copy in its Sent folder. When replying, use the account the original message is in. Always show the user the sending account, final recipients, subject and body and get their explicit confirmation before calling this tool.",
      inputSchema: { ...compose, saveToSent: z.boolean().default(true) },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    ({ account, ...args }) => run(() => pick(account).send(args)),
  );

  server.registerTool(
    "save_draft",
    {
      title: "Save a draft",
      description: "Save a message to the account's Drafts folder without sending it, so the user can review and send it from their mail app.",
      inputSchema: compose,
    },
    ({ account, ...args }) => run(() => pick(account).saveDraft(args)),
  );
}

await server.connect(new StdioServerTransport());
console.error(`mail-mcp ready: ${describeAccounts}`);
