// Username, password and recovery-email rules. The server enforces these (server/src/passwords.js
// imports this file); the site uses the same code to explain a problem before you even press the
// button.

export const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 200;

// The account of the person who made the site. It's quietly labelled "site creator" wherever
// players see it.
export const CREATOR = 'derdzakistan';
export const isCreator = (name) => String(name || '').trim().toLowerCase() === CREATOR;

// A player's bio: one line under their name on their profile, at most MAX_BIO characters.
export const MAX_BIO = 100;

// A bio as it's saved: line breaks and tabs become spaces, invisible characters that could hide
// or reverse text are dropped, and spaces at the ends are trimmed.
export function cleanBio(text) {
  return String(text ?? '')
    .replace(/[​‎‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Reactions to a message (friends' messages and game chat), in the order the picker shows them.
// Each player can leave one reaction on a message; picking it again takes it off.
export const REACTIONS = ['❤️', '👍', '👎', '😂', '‼️', '❓'];
export const REACTION_NAMES = { '❤️': 'Love', '👍': 'Like', '👎': 'Dislike', '😂': 'Haha', '‼️': 'Emphasize', '❓': 'Question' };
export const isReaction = (emoji) => REACTIONS.includes(emoji);

// Taking back or changing a message you sent (friends' messages and game chat), with the same
// limits as iMessage: unsend it within 2 minutes, edit it within 15 minutes, at most 5 times.
export const UNSEND_MS = 2 * 60 * 1000;
export const EDIT_MS = 15 * 60 * 1000;
export const MAX_EDITS = 5;
// Why a message (sent at `at`, edited `edits` times) can't be changed any more, or '' if it can.
export function whyNoUnsend(at, now = Date.now()) {
  return now - Number(new Date(at)) > UNSEND_MS ? 'You can only unsend a message within 2 minutes of sending it' : '';
}
export function whyNoEdit(at, edits, now = Date.now()) {
  if (edits >= MAX_EDITS) return `You can only edit a message ${MAX_EDITS} times`;
  return now - Number(new Date(at)) > EDIT_MS ? 'You can only edit a message within 15 minutes of sending it' : '';
}

// Names that could be mistaken for the site itself.
const RESERVED = new Set([
  'admin', 'administrator', 'root', 'system', 'sysadmin', 'support', 'help', 'helpdesk', 'staff',
  'mod', 'mods', 'moderator', 'moderators', 'official', 'owner', 'security', 'server', 'bot',
  'anonymous', 'guest', 'null', 'undefined', 'nobody', 'everyone', 'you', 'me', 'deleted',
  'ultimate', 'ultimatettt', 'tictactoe', 'ultimate_tic_tac_toe', 'team', 'info', 'noreply',
]);

export function isReservedUsername(name) {
  const n = String(name).toLowerCase();
  return RESERVED.has(n) || n.startsWith('admin') || n.startsWith('official') || n.startsWith('moderator');
}

// The most guessed passwords, as base words: "Password2024!", "qwerty123456" and the like are
// caught by stripping digits and symbols from the end before checking.
const COMMON_WORDS = new Set([
  'password', 'passw0rd', 'pass', 'qwerty', 'qwertyuiop', 'asdfgh', 'asdfghjkl', 'zxcvbnm', 'iloveyou',
  'letmein', 'welcome', 'football', 'baseball', 'basketball', 'soccer', 'hockey', 'dragon', 'monkey',
  'sunshine', 'princess', 'superman', 'batman', 'starwars', 'computer', 'trustno', 'abc', 'abcdef',
  'admin', 'login', 'master', 'shadow', 'michael', 'jordan', 'jennifer', 'charlie', 'freedom',
  'whatever', 'qazwsx', 'qwer', 'asdf', 'hello', 'hellohello', 'secret', 'changeme', 'default',
  'tictactoe', 'ultimate', 'ultimatetictactoe', 'pokemon', 'minecraft', 'fortnite', 'roblox',
  'liverpool', 'chelsea', 'arsenal', 'barcelona', 'yankees', 'lakers', 'cowboys', 'mustang',
  'ginger', 'summer', 'winter', 'spring', 'autumn', 'flower', 'cookie', 'chocolate', 'pepper',
  'killer', 'hunter', 'ranger', 'tigger', 'buster', 'daniel', 'matthew', 'andrew', 'joshua',
  'love', 'iloveu', 'lovely', 'family', 'blessed', 'jesus', 'god', 'angel', 'baby', 'babygirl',
]);

// Runs of keys or letters people type when they're asked for a password.
const SEQUENCES = [
  '0123456789012345678901234567890',
  'abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz',
  'qwertyuiopasdfghjklzxcvbnm',
  '1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik9ol0p',
  'qazwsxedcrfvtgbyhnujmikolp',
];

// -> a sentence explaining what's wrong, or null if the password is fine.
export function passwordProblem(password, username = '') {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return `Passwords need at least ${MIN_PASSWORD} characters`;
  if (password.length > MAX_PASSWORD) return `Passwords can be at most ${MAX_PASSWORD} characters`;
  const lower = password.toLowerCase();
  if (/^(.)\1+$/.test(password)) return "That's one character repeated. Pick something harder to guess.";
  if (/^\d+$/.test(password)) return 'Use some letters too, not only numbers';
  const name = String(username).toLowerCase();
  if (name.length >= 3 && lower.includes(name)) return "Don't put your username in your password";
  const base = lower.replace(/[\d\W_]+$/, '').replace(/^[\d\W_]+/, '');
  if (COMMON_WORDS.has(base) || COMMON_WORDS.has(lower)) return "That's one of the most common passwords. Pick something harder to guess.";
  for (const seq of SEQUENCES) {
    if (seq.includes(lower) || [...seq].reverse().join('').includes(lower)) return "That's a run of keys in a row. Pick something harder to guess.";
  }
  if (new Set(lower).size < 4) return 'Use a few more different characters';
  return null;
}

// Recovery emails: the usual name@example.com shape (the same check browsers use for an email
// box, plus a dot in the part after @). Quotes, spaces, < > and line breaks can't get through,
// so an address can never break out of an email's "To:" line. Compared ignoring capitals.
export const MAX_EMAIL = 254;
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// The form an email is stored and compared in: no spaces around it, all lower case.
export function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

// -> a sentence explaining what's wrong, or null if it looks like an email address.
export function emailProblem(email) {
  const e = normalizeEmail(email);
  if (!e) return 'Enter a recovery email';
  if (e.length > MAX_EMAIL || !EMAIL_RE.test(e)) return "That doesn't look like an email address";
  return null;
}
