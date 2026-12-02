import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, disallowedRecipients } from "../dist/config.js";
import { htmlToText } from "../dist/mail.js";


test("single iCloud account from MAIL_USER (v0.1 compatible)", () => {
  const { accounts } = loadConfig({ MAIL_USER: "me@icloud.com", MAIL_PASSWORD: "x" });
  assert.equal(accounts.length, 1);
  const a = accounts[0];
  assert.equal(a.name, "icloud");
  assert.deepEqual(a.imap, { host: "imap.mail.me.com", port: 993, secure: true });
  assert.deepEqual(a.smtp, { host: "smtp.mail.me.com", port: 587, secure: false });
  assert.equal(a.saveSentCopy, true);
  assert.equal(a.from, "me@icloud.com");
});

test("iCloud + Gmail from MAIL_ACCOUNTS with per-account passwords", () => {
  const { accounts } = loadConfig({
    MAIL_ACCOUNTS: JSON.stringify([
      { user: "me@icloud.com" },
      { user: "me@gmail.com", from: "Me <me@gmail.com>", allowedRecipients: "@work.com" },
    ]),
    MAIL_PASSWORD_ICLOUD: "a",
    MAIL_PASSWORD_GMAIL: "b",
  });
  const [ic, gm] = accounts;
  assert.equal(ic.name, "icloud");
  assert.equal(ic.password, "a");
  assert.equal(gm.name, "gmail");
  assert.equal(gm.provider, "gmail");
  assert.equal(gm.password, "b");
  assert.deepEqual(gm.imap, { host: "imap.gmail.com", port: 993, secure: true });
  assert.deepEqual(gm.smtp, { host: "smtp.gmail.com", port: 587, secure: false });
  assert.equal(gm.saveSentCopy, false, "Gmail stores sent mail itself");
  assert.deepEqual(gm.allowedRecipients, ["@work.com"]);
  assert.deepEqual(ic.allowedRecipients, []);
});

test("config problems are all reported together", () => {
  assert.throws(() => loadConfig({}), /No accounts configured/);
  if (process.platform !== "darwin") {
    assert.throws(
      () => loadConfig({ MAIL_ACCOUNTS: JSON.stringify([{ user: "a@icloud.com" }, { user: "b@example.org" }]) }),
      (err) => /a@icloud.com: no password/.test(err.message) && /needs imap.host/.test(err.message),
    );
  }
  assert.throws(
    () => loadConfig({ MAIL_ACCOUNTS: JSON.stringify([{ user: "a@gmail.com", password: "x" }, { user: "b@gmail.com", password: "y" }]) }),
    /two accounts are named "gmail"/,
  );
});

test("global read-only and allow-list", () => {
  const { accounts } = loadConfig({ MAIL_USER: "me@icloud.com", MAIL_PASSWORD: "x", MAIL_READ_ONLY: "1", MAIL_ALLOWED_RECIPIENTS: "boss@work.com, @family.be" });
  assert.equal(accounts[0].readOnly, true);
  assert.deepEqual(disallowedRecipients(accounts[0].allowedRecipients, ["Boss <boss@work.com>", "mum@family.be", "x@evil.com"]), ["x@evil.com"]);
  assert.deepEqual(disallowedRecipients([], ["x@evil.com"]), []);
});

test("htmlToText", () => {
  assert.equal(htmlToText("<style>x</style><p>Ciao&nbsp;<b>Luca</b></p><p>a &amp; b</p>"), "Ciao Luca\na & b");
});
