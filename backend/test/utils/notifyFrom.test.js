const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const nodemailer = require('nodemailer');
const { fromAddress } = require('../../utils/notify');

const saved = { from: process.env.SMTP_FROM, user: process.env.SMTP_USER };
const put = (k, v) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
afterEach(() => {
  put('SMTP_FROM', saved.from);
  put('SMTP_USER', saved.user);
});

/** The From header as nodemailer really writes it. */
async function header() {
  const t = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const info = await t.sendMail({ from: fromAddress(), to: 'k@example.com', subject: 's', text: 't' });
  return info.message.toString().match(/^From: (.*)$/m)[1].trim();
}

test('a full "Name <address>" SMTP_FROM is not wrapped a second time', async () => {
  put('SMTP_FROM', 'Marutham Agrolink <a@example.com>');
  assert.strictEqual(await header(), 'Marutham Agrolink <a@example.com>');
});

test('a bare SMTP_FROM, or only SMTP_USER, gets the brand name', async () => {
  put('SMTP_FROM', 'a@example.com');
  assert.strictEqual(await header(), 'Marutham Agrolink <a@example.com>');
  put('SMTP_FROM', undefined);
  put('SMTP_USER', 'b@example.com');
  assert.strictEqual(await header(), 'Marutham Agrolink <b@example.com>');
});
