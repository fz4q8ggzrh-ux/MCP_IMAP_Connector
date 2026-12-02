import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig, disallowedRecipients } from "../dist/config.js";
import { htmlToText } from "../dist/mail.js";

const base = { MAIL_USER: "me@icloud.com", MAIL_PASSWORD: "x" };

test("iCloud defaults", () => {
  const c = loadConfig(base);
  assert.equal(c.imap.host, "imap.mail.me.com");
  assert.equal(c.imap.port, 993);
  assert.equal(c.imap.secure, true);
  assert.equal(c.smtp.host, "smtp.mail.me.com");
  assert.equal(c.smtp.port, 587);
  assert.equal(c.smtp.secure, false);
  assert.equal(c.from, "me@icloud.com");
});

test("missing user or password fails clearly", () => {
  assert.throws(() => loadConfig({}), /MAIL_USER/);
  if (process.platform !== "darwin") assert.throws(() => loadConfig({ MAIL_USER: "a@b.c" }), /No password/);
});

test("recipient allow-list", () => {
  const c = loadConfig({ ...base, MAIL_ALLOWED_RECIPIENTS: "boss@work.com, @family.be" });
  assert.deepEqual(disallowedRecipients(c, ["Boss <boss@work.com>", "mum@family.be", "x@evil.com"]), ["x@evil.com"]);
  assert.deepEqual(disallowedRecipients(loadConfig(base), ["x@evil.com"]), []);
});

test("htmlToText", () => {
  assert.equal(htmlToText("<style>x</style><p>Ciao&nbsp;<b>Luca</b></p><p>a &amp; b</p>"), "Ciao Luca\na & b");
});
