// Sending email: recovery codes and account notices, from the game's own mailbox at LuxSci.
//
// The server talks to LuxSci's mail server directly (SMTP), over a connection that is encrypted
// from the first byte (port 6465). Settings, in wrangler.toml:
//   SMTP_HOST, SMTP_PORT, SMTP_USER   where to send from (not secret)
//   MAIL_FROM_NAME                    the sender name people see ("Ultimate Tic Tac Toe")
// and one secret, set in Cloudflare and never in the code:
//   SMTP_PASSWORD                     the mailbox password
//
// Without SMTP_PASSWORD (for example when running the server on your own computer), nothing is
// sent: the email is printed in the server's log instead, so codes can still be tried out.
//
// Every email is plain text: it's what recovery emails need, and it's the least likely to be
// taken for spam.

import { connect } from 'cloudflare:sockets';

const TIMEOUT_MS = 20000;
const SITE = 'https://ultimate-ttt.mkoinvent.com';

function settings(env) {
  return {
    host: env.SMTP_HOST || 'email1.luxsci.com',
    port: Number(env.SMTP_PORT) || 6465,
    user: env.SMTP_USER || 'ultimate-ttt@mkoinvent.com',
    fromName: env.MAIL_FROM_NAME || 'Ultimate Tic Tac Toe',
    password: env.SMTP_PASSWORD || '',
  };
}

// Sends one email. Throws if the mail server refuses it or doesn't answer.
export async function sendMail(env, { to, subject, text }) {
  const s = settings(env);
  const message = buildMessage(s, to, subject, text);
  if (!s.password) {
    console.log(`[Email not sent, because SMTP_PASSWORD isn't set. It would have been:]\n${message}`);
    return;
  }
  const socket = connect({ hostname: s.host, port: s.port }, { secureTransport: 'on' });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.pipeThrough(new TextDecoderStream()).getReader();
  const io = {
    write: (line) => writer.write(new TextEncoder().encode(line)),
    read: async () => { const { value, done } = await reader.read(); return done ? null : value; },
  };
  let timer;
  try {
    await Promise.race([
      smtpSession(io, s, to, message),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The mail server stopped answering')), TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    socket.close().catch(() => {});
  }
}

// The SMTP conversation itself: log in, say who it's from and to, send the message. `io` is
// { write(text), read() -> next text from the server, or null when it hangs up }, so the same
// steps can be tested without Cloudflare.
export async function smtpSession(io, s, to, message) {
  let buffer = '';
  const reply = async (expected, step) => {
    let m;
    // A reply ends with a line "NNN text" (a space after the number; "NNN-" means more lines follow).
    while (!(m = buffer.match(/^(?:\d{3}-[^\n]*\n)*(\d{3})[ \r][^\n]*\n/))) {
      const chunk = await io.read();
      if (chunk === null) throw new Error(`The mail server hung up (${step})`);
      buffer += chunk;
    }
    buffer = buffer.slice(m[0].length);
    if (!expected.includes(Number(m[1]))) throw new Error(`The mail server refused ${step}: ${m[0].trim()}`);
  };
  const send = async (line, expected, step) => {
    await io.write(`${line}\r\n`);
    await reply(expected, step);
  };
  const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
  await reply([220], 'the connection');
  await send(`EHLO ${s.user.split('@')[1] || 'localhost'}`, [250], 'the greeting');
  await send('AUTH LOGIN', [334], 'logging in');
  await send(b64(s.user), [334], 'the username');
  await send(b64(s.password), [235], 'the password');
  await send(`MAIL FROM:<${s.user}>`, [250], 'the sender');
  await send(`RCPT TO:<${to}>`, [250, 251], 'the recipient');
  await send('DATA', [354], 'starting the message');
  await send(`${message}\r\n.`, [250], 'the message');
  await io.write('QUIT\r\n').catch(() => {});
}

// The email as the mail server receives it: headers, a blank line, then the text. Lines that
// start with "." are doubled, or the server would take them for the end of the message.
export function buildMessage(s, to, subject, text) {
  const now = new Date();
  const domain = s.user.split('@')[1] || 'localhost';
  const headers = [
    `From: "${s.fromName}" <${s.user}>`,
    `To: <${to}>`,
    `Subject: ${subject}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    'Auto-Submitted: auto-generated',
  ];
  const body = String(text).replace(/\r?\n/g, '\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}`.replace(/^\./gm, '..');
}

// ---------- the emails themselves ----------

const signature = `\n\n- Ultimate Tic Tac Toe\n${SITE}`;
const notYou = "If this wasn't you, you can ignore this email.";

export const emails = {
  // Creating an account: prove the email is yours.
  signupCode: (code, username) => ({
    subject: `${code} is your Ultimate Tic Tac Toe code`,
    text: `Your code is: ${code}\n\nType it in to finish creating your account "${username}". It works for 15 minutes.\n\n${notYou} No account is made without the code.${signature}`,
  }),
  // Forgot your username or password.
  resetCode: (code, username) => ({
    subject: `${code} is your Ultimate Tic Tac Toe code`,
    text: `Your username is: ${username}\nYour code is: ${code}\n\nType the code in to choose a new password. It works for 15 minutes.\n\n${notYou} Your password stays the same unless the code is used.${signature}`,
  }),
  // Adding or changing the recovery email: prove the new one is yours.
  emailCode: (code, username) => ({
    subject: `${code} is your Ultimate Tic Tac Toe code`,
    text: `Your code is: ${code}\n\nType it in to make this the recovery email for your account "${username}". It works for 15 minutes.\n\n${notYou}${signature}`,
  }),
  // Sent to the old address once the recovery email has changed.
  emailChanged: (username, newEmail) => ({
    subject: 'Your recovery email was changed',
    text: `The recovery email for your Ultimate Tic Tac Toe account "${username}" was just changed to ${maskEmail(newEmail)}. This address won't get emails about the account any more.\n\nIf you didn't do this, someone else may know your password. Log in, change your password, and change the recovery email back.${signature}`,
  }),
  // The site's creator removed the account because its username wasn't appropriate.
  usernameRemoved: (username) => ({
    subject: 'Your Ultimate Tic Tac Toe account was removed',
    text: `Your Ultimate Tic Tac Toe account "${username}" was removed because its username isn't allowed on the site. Its rating, friends and messages were deleted with it, and that username can't be used again.\n\nYou're welcome to create a new account with a different username.${signature}`,
  }),
  passwordChanged: (username, how) => ({
    subject: 'Your password was changed',
    text: `The password for your Ultimate Tic Tac Toe account "${username}" was just ${how === 'reset' ? 'reset with a code sent to this email' : 'changed'}. You've been logged out on your other devices.\n\nIf you didn't do this, tap "Forgot your username or password?" on the login screen to choose a new password.${signature}`,
  }),
};

// "mi***@gmail.com": enough to recognise an address without giving it away.
export function maskEmail(email) {
  const [name, domain] = String(email).split('@');
  return `${name.slice(0, 2)}${'*'.repeat(Math.max(3, name.length - 2))}@${domain}`;
}
