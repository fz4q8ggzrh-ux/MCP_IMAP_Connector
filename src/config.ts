import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Provider = "icloud" | "gmail" | "custom";

export interface ServerEndpoint {
  host: string;
  port: number;
  secure: boolean;
}

export interface AccountConfig {
  name: string;
  provider: Provider;
  user: string;
  imapUser: string;
  from: string;
  password: string;
  imap: ServerEndpoint;
  smtp: ServerEndpoint;
  /** Append a copy of sent mail to the Sent folder. Off for Gmail, which does it server-side. */
  saveSentCopy: boolean;
  sentFolder?: string;
  draftsFolder?: string;
  readOnly: boolean;
  allowedRecipients: string[];
  tlsRejectUnauthorized: boolean;
}

export interface Config {
  accounts: AccountConfig[];
  downloadDir: string;
}

interface Preset {
  imap: ServerEndpoint;
  smtp: ServerEndpoint;
  saveSentCopy: boolean;
}

export const PRESETS: Record<Exclude<Provider, "custom">, Preset> = {
  // https://support.apple.com/102525
  icloud: {
    imap: { host: "imap.mail.me.com", port: 993, secure: true },
    smtp: { host: "smtp.mail.me.com", port: 587, secure: false },
    saveSentCopy: true,
  },
  // https://support.google.com/mail/answer/7126229
  gmail: {
    imap: { host: "imap.gmail.com", port: 993, secure: true },
    smtp: { host: "smtp.gmail.com", port: 587, secure: false },
    saveSentCopy: false,
  },
};

/** Shape of one account in the JSON config (file or MAIL_ACCOUNTS). */
interface RawAccount {
  name?: string;
  provider?: string;
  user?: string;
  imapUser?: string;
  from?: string;
  password?: string;
  keychainService?: string;
  imap?: Partial<ServerEndpoint>;
  smtp?: Partial<ServerEndpoint>;
  saveSentCopy?: boolean;
  sentFolder?: string;
  draftsFolder?: string;
  readOnly?: boolean;
  allowedRecipients?: string[] | string;
  tlsRejectUnauthorized?: boolean;
}

interface RawConfig {
  accounts?: RawAccount[];
  downloadDir?: string;
  readOnly?: boolean;
  allowedRecipients?: string[] | string;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function list(value: string[] | string | undefined): string[] {
  const arr = Array.isArray(value) ? value : (value ?? "").split(",");
  return arr.map((s) => s.trim().toLowerCase()).filter(Boolean);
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

function guessProvider(user: string): Provider {
  const domain = user.slice(user.lastIndexOf("@") + 1).toLowerCase();
  if (["icloud.com", "me.com", "mac.com"].includes(domain)) return "icloud";
  if (["gmail.com", "googlemail.com"].includes(domain)) return "gmail";
  return "custom";
}

/** Single account from the MAIL_* variables (backwards compatible with v0.1). */
function accountFromEnv(env: NodeJS.ProcessEnv): RawAccount {
  const endpoint = (prefix: "IMAP" | "SMTP"): Partial<ServerEndpoint> => {
    const port = env[`MAIL_${prefix}_PORT`];
    const secure = env[`MAIL_${prefix}_SECURE`];
    return {
      ...(env[`MAIL_${prefix}_HOST`] ? { host: env[`MAIL_${prefix}_HOST`] } : {}),
      ...(port ? { port: Number(port) } : {}),
      ...(secure ? { secure: bool(secure, true) } : {}),
    };
  };
  return {
    name: env.MAIL_ACCOUNT_NAME,
    provider: env.MAIL_PROVIDER,
    user: env.MAIL_USER,
    imapUser: env.MAIL_IMAP_USER,
    from: env.MAIL_FROM,
    keychainService: env.MAIL_KEYCHAIN_SERVICE,
    imap: endpoint("IMAP"),
    smtp: endpoint("SMTP"),
    saveSentCopy: env.MAIL_SAVE_SENT_COPY ? bool(env.MAIL_SAVE_SENT_COPY, true) : undefined,
    sentFolder: env.MAIL_SENT_FOLDER,
    draftsFolder: env.MAIL_DRAFTS_FOLDER,
  };
}

function readRawConfig(env: NodeJS.ProcessEnv): { raw: RawConfig; source: string } {
  if (env.MAIL_CONFIG) {
    return { raw: JSON.parse(readFileSync(env.MAIL_CONFIG, "utf8")), source: env.MAIL_CONFIG };
  }
  if (env.MAIL_ACCOUNTS) {
    const parsed = JSON.parse(env.MAIL_ACCOUNTS);
    return { raw: Array.isArray(parsed) ? { accounts: parsed } : parsed, source: "MAIL_ACCOUNTS" };
  }
  if (env.MAIL_USER) {
    return { raw: { accounts: [accountFromEnv(env)] }, source: "MAIL_USER" };
  }
  const file = join(homedir(), ".config", "mail-mcp", "config.json");
  if (existsSync(file)) return { raw: JSON.parse(readFileSync(file, "utf8")), source: file };
  throw new Error(
    "No accounts configured. Create ~/.config/mail-mcp/config.json, or set MAIL_CONFIG, MAIL_ACCOUNTS or MAIL_USER.",
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const { raw, source } = readRawConfig(env);
  const rawAccounts = raw.accounts ?? [];
  if (rawAccounts.length === 0) throw new Error(`No accounts in ${source}`);

  const globalReadOnly = bool(env.MAIL_READ_ONLY, raw.readOnly ?? false);
  const globalAllowed = list(env.MAIL_ALLOWED_RECIPIENTS || raw.allowedRecipients);
  const tlsReject = bool(env.MAIL_TLS_REJECT_UNAUTHORIZED, true);

  const problems: string[] = [];
  const accounts: AccountConfig[] = [];
  for (const [i, a] of rawAccounts.entries()) {
    const user = a.user?.trim();
    if (!user) {
      problems.push(`account #${i + 1}: "user" is missing (your full email address)`);
      continue;
    }
    const provider = (a.provider?.toLowerCase() as Provider | undefined) ?? guessProvider(user);
    if (!["icloud", "gmail", "custom"].includes(provider)) {
      problems.push(`${user}: unknown provider "${a.provider}" (use icloud, gmail or custom)`);
      continue;
    }
    const name = (a.name?.trim() || (provider === "custom" ? user : provider)).toLowerCase();
    const preset = provider === "custom" ? undefined : PRESETS[provider];

    const imap = { ...preset?.imap, ...a.imap } as Partial<ServerEndpoint>;
    const smtp = { ...preset?.smtp, ...a.smtp } as Partial<ServerEndpoint>;
    if (!imap.host || !smtp.host) {
      problems.push(`${user}: provider "custom" needs imap.host and smtp.host`);
      continue;
    }
    const imapPort = imap.port ?? 993;
    const smtpPort = smtp.port ?? 587;

    const envPassword = env[`MAIL_PASSWORD_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`];
    const keychainService = a.keychainService || "mail-mcp";
    const password =
      envPassword || a.password || (rawAccounts.length === 1 ? env.MAIL_PASSWORD : undefined) || passwordFromKeychain(keychainService, user);
    if (!password) {
      problems.push(
        `${user}: no password. Store an app password in the Keychain:\n    security add-generic-password -s ${keychainService} -a ${user} -w`,
      );
      continue;
    }

    accounts.push({
      name,
      provider,
      user,
      imapUser: a.imapUser?.trim() || user,
      from: a.from?.trim() || user,
      password,
      // Implicit TLS everywhere except the plain IMAP port 143 (which we refuse to use without STARTTLS anyway).
      imap: { host: imap.host, port: imapPort, secure: imap.secure ?? imapPort !== 143 },
      // 465 = implicit TLS; anything else = STARTTLS, which is required.
      smtp: { host: smtp.host, port: smtpPort, secure: smtp.secure ?? smtpPort === 465 },
      saveSentCopy: a.saveSentCopy ?? preset?.saveSentCopy ?? true,
      sentFolder: a.sentFolder || undefined,
      draftsFolder: a.draftsFolder || undefined,
      readOnly: globalReadOnly || (a.readOnly ?? false),
      allowedRecipients: a.allowedRecipients !== undefined ? list(a.allowedRecipients) : globalAllowed,
      tlsRejectUnauthorized: a.tlsRejectUnauthorized ?? tlsReject,
    });
  }

  const names = accounts.map((a) => a.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) problems.push(`two accounts are named "${dup}"; give them distinct "name" values`);
  if (problems.length) throw new Error(`Configuration problems (${source}):\n- ${problems.join("\n- ")}`);

  return {
    accounts,
    downloadDir: env.MAIL_DOWNLOAD_DIR || raw.downloadDir || join(homedir(), "Downloads", "mail-mcp"),
  };
}

/** Returns the recipients that are not covered by the allow-list (empty allow-list = all allowed). */
export function disallowedRecipients(allowed: string[], recipients: string[]): string[] {
  if (allowed.length === 0) return [];
  return recipients.filter((raw) => {
    const addr = extractAddress(raw).toLowerCase();
    const domain = addr.slice(addr.lastIndexOf("@"));
    return !allowed.some((rule) => (rule.startsWith("@") ? rule === domain : rule === addr));
  });
}

/** "Name <a@b.c>" -> "a@b.c" */
export function extractAddress(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
}
