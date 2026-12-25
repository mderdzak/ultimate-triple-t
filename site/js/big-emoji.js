// Big emoji in a conversation, for friends' messages (social.js) and game chat (app.js). It works
// like iMessage: a message that's nothing but one emoji shows very big, two or three next to each
// other show big, and neither has a bubble behind it. Four or more, or any with words, spaces or
// punctuation, are an ordinary message. The box you type in shows the same sizes before you send.
// The sizes are in css/style.css (.big-emoji).
//
// sizeEmoji(el, text)   el: the message's .msg-text element, text: what the message says
// sizeTyped(box)        the same for a box being typed in: call it whenever what's in it changes
const MOST = 3;

// One emoji, as people count them. Some are built from several parts: a flag is two letters, a
// thumbs-up can carry a skin tone, and a family is several people joined together. Plain digits
// and signs like © only count when they're in their emoji form.
const FLAG = '\\p{Regional_Indicator}{2}';
const KEYCAP = '[0-9#*]\\uFE0F?\\u20E3';
const PART = '\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})?';
const JOINED = `${PART}(?:\\u200D${PART})+`;
const REGION_FLAG = '\\u{1F3F4}[\\u{E0020}-\\u{E007E}]+\\u{E007F}'; // Scotland, Wales, England
const SINGLE = '\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier})|\\p{Emoji_Presentation}(?!\\uFE0E)';
const ONE = `(?:${[FLAG, KEYCAP, JOINED, REGION_FLAG, SINGLE].join('|')})`;
const ONLY_EMOJI = new RegExp(`^${ONE}{1,${MOST}}$`, 'u');
const EACH = new RegExp(ONE, 'gu');

// How many emoji the message is (1 to 3), or 0 if it's an ordinary message.
export function emojiCount(text) {
  return ONLY_EMOJI.test(text) ? text.match(EACH).length : 0;
}

export function sizeEmoji(el, text) {
  const n = emojiCount(text);
  el.classList.toggle('big-emoji', n > 0);
  el.classList.toggle('one', n === 1);
}

export function sizeTyped(box) {
  // A taller box leaves less room for the conversation: if it was at the end, keep it there.
  const chat = box.closest('.chat-form')?.parentElement;
  const log = chat?.querySelector('.thread:not([hidden]) .chat-log') || chat?.querySelector('.chat-log');
  const atEnd = log && log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  sizeEmoji(box, box.value.trim());
  if (atEnd) log.scrollTop = log.scrollHeight;
}
