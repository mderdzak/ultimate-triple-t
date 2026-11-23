// Sends one test email through the game's mailbox (LuxSci), to check the mail settings work
// before the game server uses them for password-recovery emails.
//
// Run it on your own computer (needs Node, which you already have for wrangler):
//   cd server
//   node scripts/send-test-email.mjs you@example.com
//
// It asks for the mailbox password and hides it as you type. The password is only sent to the
// mail server over an encrypted connection; it isn't saved or printed anywhere.
// (It can also be given as the SMTP_PASSWORD environment variable instead of typing it.)

import tls from 'node:tls';
import readline from 'node:readline';
import crypto from 'node:crypto';

const HOST = 'email1.luxsci.com';
const PORT = 6465; // LuxSci's secure SMTP port (encrypted from the start)
const USER = 'ultimate-ttt@mkoinvent.com';
const FROM_NAME = 'Ultimate Tic-Tac-Toe';

const to = process.argv[2];
if (!to || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) {
  console.error('Usage: node scripts/send-test-email.mjs recipient@example.com');
  process.exit(1);
}

// Ask for the password without showing it on screen.
function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

const password = process.env.SMTP_PASSWORD || (await askHidden(`Password for ${USER}: `));
if (!password) { console.error('No password given.'); process.exit(1); }

// A tiny SMTP conversation: wait for each reply from the server and check its code.
const socket = tls.connect({ host: HOST, port: PORT, servername: HOST });
socket.setEncoding('utf8');
socket.setTimeout(20000, () => { console.error('The mail server stopped answering.'); process.exit(1); });
socket.on('error', (e) => { console.error('Could not talk to the mail server:', e.message); process.exit(1); });

let buffer = '';
const waiting = [];
socket.on('data', (chunk) => {
  buffer += chunk;
  // A reply is finished when a line starts with "NNN " (a space, not a dash).
  let m;
  while ((m = buffer.match(/^(?:\d{3}-[^\n]*\n)*(\d{3}) [^\n]*\n/))) {
    buffer = buffer.slice(m[0].length);
    waiting.shift()?.(m[0]);
  }
});
const nextReply = () => new Promise((resolve) => waiting.push(resolve));

async function step(label, command, expectedCode, secret = false) {
  if (command !== null) socket.write(command + '\r\n');
  const reply = await nextReply();
  const code = reply.slice(0, 3);
  console.log(`${label.padEnd(14)} ${code} ${secret ? '' : reply.split('\n')[0].slice(4).trim()}`);
  if (!String(expectedCode).split('|').includes(code)) {
    console.error(`\nThe server said no at "${label}":\n${reply}`);
    socket.end();
    process.exit(1);
  }
  return reply;
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const now = new Date();
const message = [
  `From: ${FROM_NAME} <${USER}>`,
  `To: <${to}>`,
  `Subject: Test email from Ultimate Tic-Tac-Toe`,
  `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
  `Message-ID: <${crypto.randomUUID()}@mkoinvent.com>`,
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: 8bit',
  '',
  'Hello!',
  '',
  `This is a test email sent from ${USER} through the LuxSci mail server.`,
  'If you are reading it, the settings work and the game can use this address',
  'to send password-recovery emails.',
  '',
  `Sent ${now.toISOString()}`,
].join('\r\n')
  // Lines starting with "." must be doubled, or the server thinks the message ended early.
  .replace(/^\./gm, '..');

await step('connected', null, 220);
await step('hello', `EHLO mkoinvent.com`, 250);
await step('log in', 'AUTH LOGIN', 334);
await step('  user', b64(USER), 334);
await step('  password', b64(password), 235, true);
await step('from', `MAIL FROM:<${USER}>`, 250);
await step('to', `RCPT TO:<${to}>`, '250|251');
await step('message', 'DATA', 354);
await step('  sent', message + '\r\n.', 250);
await step('goodbye', 'QUIT', 221);
console.log(`\nDone: the test email to ${to} was accepted by the mail server. Check that inbox (and spam).`);
socket.destroy();
process.exit(0);
