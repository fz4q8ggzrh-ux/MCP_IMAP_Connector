#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { MailClient } from "./mail.js";

const config = loadConfig();
const mail = new MailClient(config);

const server = new McpServer({ name: "mail-mcp", version: "0.1.0" });

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

async function run(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    return { isError: true, content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }] };
  }
}

const folder = z.string().default("INBOX").describe('Mailbox path, e.g. "INBOX", "Sent Messages", "Archive"');
const uid = z.number().int().positive().describe("Message UID (from search_messages)");
const uids = z.array(z.number().int().positive()).min(1).describe("Message UIDs (from search_messages)");
const addresses = z.array(z.string()).describe('Addresses, e.g. "Name <a@b.com>" or "a@b.com"');

server.registerTool(
  "list_folders",
  {
    title: "List mail folders",
    description: "List all IMAP folders with message and unread counts.",
    annotations: { readOnlyHint: true },
  },
  () => run(() => mail.listFolders()),
);

server.registerTool(
  "search_messages",
  {
    title: "Search messages",
    description:
      "Search a folder and return message summaries (uid, date, from, to, subject, flags), newest first. All filters are combined with AND. With no filters, returns the latest messages.",
    inputSchema: {
      folder,
      from: z.string().optional().describe("Substring of the sender"),
      to: z.string().optional().describe("Substring of a recipient"),
      subject: z.string().optional().describe("Substring of the subject"),
      text: z.string().optional().describe("Text anywhere in headers or body"),
      since: z.string().optional().describe("Only messages on/after this date (YYYY-MM-DD)"),
      before: z.string().optional().describe("Only messages before this date (YYYY-MM-DD)"),
      unseen: z.boolean().optional().describe("true = only unread, false = only read"),
      flagged: z.boolean().optional().describe("true = only flagged"),
      limit: z.number().int().min(1).max(200).default(20),
    },
    annotations: { readOnlyHint: true },
  },
  (args) => run(() => mail.search(args)),
);

server.registerTool(
  "read_message",
  {
    title: "Read a message",
    description: "Read one message: headers, plain-text body and the list of attachments. Does not mark it as read unless markAsRead is true.",
    inputSchema: {
      folder,
      uid,
      markAsRead: z.boolean().default(false),
      maxChars: z.number().int().min(500).max(200_000).default(20_000).describe("Truncate the body to this many characters"),
    },
    annotations: { readOnlyHint: true },
  },
  (args) => run(() => mail.read(args)),
);

server.registerTool(
  "save_attachment",
  {
    title: "Save an attachment",
    description: `Save an attachment to ${config.downloadDir} and return its path. Small text attachments are also returned inline.`,
    inputSchema: { folder, uid, index: z.number().int().min(0).describe("Attachment index from read_message") },
  },
  (args) => run(() => mail.saveAttachment(args)),
);

if (!config.readOnly) {
  server.registerTool(
    "set_flags",
    {
      title: "Mark read/unread or flagged",
      description: "Mark messages as read/unread and/or flagged/unflagged.",
      inputSchema: { folder, uids, seen: z.boolean().optional(), flagged: z.boolean().optional() },
      annotations: { idempotentHint: true },
    },
    (args) => run(() => mail.setFlags(args)),
  );

  server.registerTool(
    "move_messages",
    {
      title: "Move messages",
      description: 'Move messages to another folder (e.g. "Archive", "Junk", "Deleted Messages").',
      inputSchema: { folder, uids, destination: z.string() },
      annotations: { destructiveHint: true },
    },
    (args) => run(() => mail.move(args)),
  );

  const compose = {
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
      .describe("Message being replied to; sets In-Reply-To/References so the reply stays in the thread"),
  };

  server.registerTool(
    "send_email",
    {
      title: "Send an email",
      description:
        "Send an email over SMTP and save a copy to the Sent folder. Always show the user the final recipients, subject and body and get their explicit confirmation before calling this tool.",
      inputSchema: { ...compose, saveToSent: z.boolean().default(true) },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    (args) => run(() => mail.send(args)),
  );

  server.registerTool(
    "save_draft",
    {
      title: "Save a draft",
      description: "Save a message to the Drafts folder without sending it, so the user can review and send it from Mail.",
      inputSchema: compose,
    },
    (args) => run(() => mail.saveDraft(args)),
  );
}

await server.connect(new StdioServerTransport());
console.error(`mail-mcp ready (${config.user} via ${config.imap.host}${config.readOnly ? ", read-only" : ""})`);
