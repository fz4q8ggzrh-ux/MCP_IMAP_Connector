import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export interface MailConfig {
  user: string;
  imapUser: string;
  from: string;
  password: string;
  imap: { host: string; port: number; secure: boolean };
  smtp: { host: string; port: number; secure: boolean };
  readOnly: boolean;
  allowedRecipients: string[];
  downloadDir: string;
  sentFolder?: string;
  draftsFolder?: string;
  tlsRejectUnauthorized: boolean;
}

// iCloud Mail defaults (https://support.apple.com/102525).
const DEFAULTS = {
  imapHost: "imap.mail.me.com",
  imapPort: 993,
  smtpHost: "smtp.mail.me.com",
  smtpPort: 587,
};

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function passwordFromKeychain(service: string, account: string): string | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    return execFileSync("security", ["find-generic-password", "-s", service, "-a", account, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MailConfig {
  const user = env.MAIL_USER?.trim();
  if (!user) {
    throw new Error("MAIL_USER is not set. Set it to your iCloud address, e.g. name@icloud.com.");
  }

  const keychainService = env.MAIL_KEYCHAIN_SERVICE?.trim() || "mail-mcp";
  const password = env.MAIL_PASSWORD || passwordFromKeychain(keychainService, user);
  if (!password) {
    throw new Error(
      `No password found. Set MAIL_PASSWORD, or store an app-specific password in the macOS Keychain:\n` +
        `  security add-generic-password -s ${keychainService} -a ${user} -w`,
    );
  }

  const imapPort = Number(env.MAIL_IMAP_PORT || DEFAULTS.imapPort);
  const smtpPort = Number(env.MAIL_SMTP_PORT || DEFAULTS.smtpPort);

  return {
    user,
    imapUser: env.MAIL_IMAP_USER?.trim() || user,
    from: env.MAIL_FROM?.trim() || user,
    password,
    imap: {
      host: env.MAIL_IMAP_HOST || DEFAULTS.imapHost,
      port: imapPort,
      secure: bool(env.MAIL_IMAP_SECURE, imapPort !== 143),
    },
    smtp: {
      host: env.MAIL_SMTP_HOST || DEFAULTS.smtpHost,
      port: smtpPort,
      // 465 = implicit TLS; 587 = STARTTLS (upgraded and required below).
      secure: bool(env.MAIL_SMTP_SECURE, smtpPort === 465),
    },
    readOnly: bool(env.MAIL_READ_ONLY, false),
    allowedRecipients: (env.MAIL_ALLOWED_RECIPIENTS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    downloadDir: env.MAIL_DOWNLOAD_DIR || join(homedir(), "Downloads", "mail-mcp"),
    sentFolder: env.MAIL_SENT_FOLDER || undefined,
    draftsFolder: env.MAIL_DRAFTS_FOLDER || undefined,
    tlsRejectUnauthorized: bool(env.MAIL_TLS_REJECT_UNAUTHORIZED, true),
  };
}

/** Returns the recipients that are not covered by MAIL_ALLOWED_RECIPIENTS (empty list = all allowed). */
export function disallowedRecipients(config: MailConfig, recipients: string[]): string[] {
  if (config.allowedRecipients.length === 0) return [];
  return recipients.filter((raw) => {
    const addr = extractAddress(raw).toLowerCase();
    const domain = addr.slice(addr.lastIndexOf("@"));
    return !config.allowedRecipients.some((rule) => (rule.startsWith("@") ? rule === domain : rule === addr));
  });
}

/** "Name <a@b.c>" -> "a@b.c" */
export function extractAddress(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
}
