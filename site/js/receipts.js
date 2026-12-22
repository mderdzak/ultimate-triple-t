// "Delivered" and "Read 3:42 PM" under your own messages, for friends' messages (social.js) and
// game chat (app.js). It works like iMessage: "Read" shows only under the last message the other
// person has read, and "Delivered" under my newest message if they haven't read that one yet. A
// message is delivered as soon as the game server has it (whichever devices they use).
//
// receiptLabels(list) -> Map of message id -> label
//   list     my messages in the conversation, oldest first: [{ id, read, readAt }]
//            (leave out unsent ones and ones still being sent)
// receiptLine(label) -> the element to put under that message
import { shortWhen } from './timestamps.js?v=1';

export function receiptLabels(list) {
  const labels = new Map();
  const read = list.reduce((found, m, i) => (m.read ? i : found), -1);
  const newest = list.length - 1;
  if (read >= 0) labels.set(list[read].id, { word: 'Read', when: list[read].readAt ? shortWhen(new Date(list[read].readAt)) : '' });
  if (newest > read) labels.set(list[newest].id, { word: 'Delivered', when: '' });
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
