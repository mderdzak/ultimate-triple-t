// Username and password rules. The server enforces these (server/src/passwords.js imports this
// file); the site uses the same code to explain a problem before you even press the button.

export const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;
export const MIN_PASSWORD = 10;
export const MAX_PASSWORD = 200;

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

// What a name looks like, so look-alikes can be caught: "Mike", "m1ke", "MIKE_" and "rnike" all
// come out as "mlke". Capitals, _ , spaces and accents are ignored, and characters that are easy to
// mistake for each other (0 and o, 1 and l and i, rn and m, vv and w, 5 and s) count as the same.
// A new username can't look like an existing one, and a player who isn't logged in can't play
// under a name that looks like someone's username.
export function nameSkeleton(name) {
  return String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/rn/g, 'm').replace(/vv/g, 'w')
    .replace(/0/g, 'o').replace(/[1i]/g, 'l').replace(/5/g, 's');
}
