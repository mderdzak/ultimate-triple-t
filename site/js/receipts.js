// "Delivered" and "Read 3:42 PM" under your own messages, for friends' messages (social.js) and
// game chat (app.js). It works like iMessage: "Read" shows only under the last message the other
// person has read, and "Delivered" only under the last one that reached a device of theirs, if
// that's a newer one. A message with neither hasn't reached them yet.
//
// receiptLabels(list) -> Map of message id -> label
//   list     my messages in the conversation, oldest first: [{ id, delivered, read, readAt }]
//            (leave out unsent ones and ones still being sent)
// receiptLine(label) -> the element to put under that message
export function receiptLabels(list) {
  const labels = new Map();
  const last = (test) => list.reduce((found, m, i) => (test(m) ? i : found), -1);
  const read = last((m) => m.read);
  const delivered = last((m) => m.delivered);
  if (read >= 0) labels.set(list[read].id, { word: 'Read', when: list[read].readAt ? whenText(new Date(list[read].readAt)) : '' });
  if (delivered > read) labels.set(list[delivered].id, { word: 'Delivered', when: '' });
  return labels;
}

export function receiptLine({ word, when }) {
  const el = document.createElement('div');
  el.className = 'msg-receipt';
  const strong = document.createElement('strong');
  strong.textContent = word;
  el.append(strong);
  if (when) el.append(` ${when}`);
  return el;
}

// The time if it was today, "Yesterday", or else the date.
function whenText(d) {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
