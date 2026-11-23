// Profile pictures. No uploads: players pick one of these, drawn here as SVG in the site's own
// colours (so they follow light and dark mode), or a letter (the first of their username) in the
// site's serif. Used by the site, and the server imports AVATAR_IDS to check a choice.
//
// Built element by element (no HTML strings) and coloured with CSS classes (no inline styles), so
// the site's Content-Security-Policy can forbid both.

// The default first: everyone starts with their letter on gold.
export const AVATAR_IDS = [
  'letter', 'letter-red', 'letter-blue', 'letter-ink',
  'x', 'o', 'board', 'crown', 'star', 'bolt', 'heart', 'moon',
  'trophy', 'flame', 'leaf', 'sun', 'diamond', 'rocket', 'note', 'cat',
  'm-logo',
];
export const DEFAULT_AVATAR = 'letter';

// Pictures only one account may use (picture -> that account's username, in lower case). Nobody
// else sees them in the picker, and the server refuses them for anyone else.
const RESERVED = { 'm-logo': 'derdzakistan' };

// May `username` use picture `id`?
export function mayUseAvatar(id, username) {
  if (!AVATAR_IDS.includes(id)) return false;
  return !RESERVED[id] || RESERVED[id] === String(username || '').trim().toLowerCase();
}

// The pictures `username` can pick from, in order.
export function avatarsFor(username) {
  return AVATAR_IDS.filter((id) => mayUseAvatar(id, username));
}

export const AVATAR_LABELS = {
  'letter': 'Letter on gold',
  'letter-red': 'Letter on red',
  'letter-blue': 'Letter on blue',
  'letter-ink': 'Letter on ink',
  x: 'X',
  o: 'O',
  board: 'Little board',
  crown: 'Crown',
  star: 'Star',
  bolt: 'Lightning',
  heart: 'Heart',
  moon: 'Moon',
  trophy: 'Trophy',
  flame: 'Flame',
  leaf: 'Leaf',
  sun: 'Sun',
  diamond: 'Diamond',
  rocket: 'Rocket',
  note: 'Music note',
  cat: 'Cat',
  'm-logo': 'M logo',
};

// Each picture: shapes in a 40 × 40 box, as [tag, attributes]. `class` picks a colour from
// css/style.css (av-f-*: fill, av-s-*: stroke).
const round = { 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
const cells = [9, 16.75, 24.5].flatMap((y) => [9, 16.75, 24.5].map((x) => ['rect', { x, y, width: 6.5, height: 6.5, rx: 1.5, class: 'av-f-bg' }]));
const PICTURES = {
  x: [['path', { d: 'M13 13l14 14M27 13L13 27', class: 'av-s-x', 'stroke-width': 4.5, fill: 'none', ...round }]],
  o: [['circle', { cx: 20, cy: 20, r: 8.5, class: 'av-s-o', 'stroke-width': 4.5, fill: 'none' }]],
  board: [
    ...cells,
    ['path', { d: 'M10.6 10.6l3.3 3.3M13.9 10.6l-3.3 3.3M26.1 26.1l3.3 3.3M29.4 26.1l-3.3 3.3', class: 'av-s-x', 'stroke-width': 1.6, fill: 'none', ...round }],
    ['circle', { cx: 20, cy: 20, r: 1.9, class: 'av-s-o', 'stroke-width': 1.6, fill: 'none' }],
    ['circle', { cx: 27.75, cy: 12.25, r: 1.9, class: 'av-s-o', 'stroke-width': 1.6, fill: 'none' }],
    ['circle', { cx: 12.25, cy: 27.75, r: 1.9, class: 'av-s-o', 'stroke-width': 1.6, fill: 'none' }],
    ['path', { d: 'M12.25 27.75L27.75 12.25', class: 'av-s-play', 'stroke-width': 1.8, fill: 'none', opacity: 0.9, ...round }],
  ],
  crown: [
    ['path', { d: 'M11 26.5L9.5 14l6 5 4.5-8 4.5 8 6-5-1.5 12.5z', class: 'av-f-play av-s-ink', 'stroke-width': 1.6, ...round }],
    ['path', { d: 'M11.5 29.5h17', class: 'av-s-ink', 'stroke-width': 1.8, fill: 'none', ...round }],
  ],
  star: [['path', { d: 'M20 9.5l3.1 6.6 7.2.9-5.3 5 1.4 7.1L20 25.6l-6.4 3.5 1.4-7.1-5.3-5 7.2-.9z', class: 'av-f-play', ...round }]],
  bolt: [['path', { d: 'M22.5 8.5L12.5 22h7l-2 9.5 10-13.5h-7z', class: 'av-f-o', ...round }]],
  heart: [['path', { d: 'M20 29.5s-9.5-5.6-9.5-12.1a5.2 5.2 0 0 1 9.5-2.9 5.2 5.2 0 0 1 9.5 2.9c0 6.5-9.5 12.1-9.5 12.1z', class: 'av-f-x' }]],
  moon: [['path', { d: 'M26.5 25.5A9.5 9.5 0 0 1 16.2 10a9.8 9.8 0 1 0 13.6 13.1 9.4 9.4 0 0 1-3.3 2.4z', class: 'av-f-play' }]],
  trophy: [
    ['path', { d: 'M14 12h-2.6a3 3 0 0 0 2.9 5M26 12h2.6a3 3 0 0 1-2.9 5', class: 'av-s-ink', 'stroke-width': 1.5, fill: 'none', ...round }],
    ['path', { d: 'M14 10h12v6.5a6 6 0 0 1-12 0z', class: 'av-f-play av-s-ink', 'stroke-width': 1.5, ...round }],
    ['path', { d: 'M18.5 22.3h3v3.6h-3z', class: 'av-f-play av-s-ink', 'stroke-width': 1.3, ...round }],
    ['rect', { x: 14, y: 25.8, width: 12, height: 3.6, rx: 1.2, class: 'av-f-ink' }],
  ],
  flame: [
    ['path', { d: 'M20 8.5c1.2 4.2 7 6.8 7 13a7 7 0 0 1-14 0c0-3.3 1.7-5 2.9-6.6.4 2.1 1.4 3.3 2.6 3.9C18.6 15.6 18.2 12 20 8.5z', class: 'av-f-x' }],
    ['path', { d: 'M20 20.5c1.2 1.6 2.9 2.8 2.9 5a2.9 2.9 0 0 1-5.8 0c0-1.7 1.3-3 2.9-5z', class: 'av-f-play' }],
  ],
  leaf: [
    ['path', { d: 'M29 10.5C18 10.5 11 15.5 11 24c0 1.8.4 3.3 1 4.4 1.3-5.3 5.3-9.5 10.8-12.1-4.6 3.2-7.7 6.6-9.3 11.3 1.2.6 2.7.9 4.3.9 8 0 11.2-8.2 11.2-18z', class: 'av-f-ok' }],
  ],
  sun: [
    ['path', { d: 'M20 8v3.2M20 28.8V32M8 20h3.2M28.8 20H32M11.5 11.5l2.3 2.3M26.2 26.2l2.3 2.3M11.5 28.5l2.3-2.3M26.2 13.8l2.3-2.3', class: 'av-s-play', 'stroke-width': 2.4, fill: 'none', ...round }],
    ['circle', { cx: 20, cy: 20, r: 5.6, class: 'av-f-play' }],
  ],
  diamond: [
    ['path', { d: 'M12.5 16.5l4-5.5h7l4 5.5L20 29.5z', class: 'av-f-o', ...round }],
    ['path', { d: 'M12.5 16.5h15M16.5 11l3.5 5.5 3.5-5.5M20 16.5v13', class: 'av-s-light', 'stroke-width': 1.1, fill: 'none', opacity: 0.75, ...round }],
  ],
  rocket: [
    ['path', { d: 'M14.6 20.5l-3.1 5.3 4.6-1.2zM25.4 20.5l3.1 5.3-4.6-1.2z', class: 'av-f-x', ...round }],
    ['path', { d: 'M17.8 25h4.4L20 30.5z', class: 'av-f-play', ...round }],
    ['path', { d: 'M20 8c3.8 3 5.5 7.8 5.5 12.8L23 24.5h-6l-2.5-3.7C14.5 15.8 16.2 11 20 8z', class: 'av-f-light' }],
    ['circle', { cx: 20, cy: 17, r: 2.4, class: 'av-f-o' }],
  ],
  note: [
    ['path', { d: 'M16.5 27.5a3.5 3.5 0 1 1-2-3.2V12.5l13-3v14.2a3.5 3.5 0 1 1-2-3.2v-7.2l-9 2.1z', class: 'av-f-ink' }],
  ],
  cat: [
    ['path', { d: 'M11 12.5l5.2 4.3a10 10 0 0 1 7.6 0l5.2-4.3V23a9 9 0 0 1-18 0z', class: 'av-f-ink', ...round }],
    ['circle', { cx: 16.4, cy: 22.6, r: 1.6, class: 'av-f-play' }],
    ['circle', { cx: 23.6, cy: 22.6, r: 1.6, class: 'av-f-play' }],
    ['path', { d: 'M18.9 26.2h2.2L20 27.5z', class: 'av-f-x', ...round }],
  ],
  // The site owner's logo: an M whose right leg stands apart, as a separate bar.
  'm-logo': [
    ['path', { d: 'M9.2 10.5h5.9l4.8 6.1h.25l3.35-4.2v7.4l-3.35 4.55h-.25l-4.5-5.8h-.25v10.95H9.2z', class: 'av-f-mlogo' }],
    ['rect', { x: 25.2, y: 10.5, width: 5.6, height: 19, class: 'av-f-mlogo' }],
  ],
};

const SVG_NS = 'http://www.w3.org/2000/svg';

// A round profile picture for `user` ({ username, avatar }). size: CSS length (e.g. '28px').
export function avatarEl(user, size = '28px') {
  const id = AVATAR_IDS.includes(user?.avatar) ? user.avatar : DEFAULT_AVATAR;
  const el = document.createElement('span');
  el.className = `avatar avatar-${id}`;
  el.style.setProperty('--size', size); // the CSS object model, which the page's policy allows
  el.setAttribute('aria-hidden', 'true');
  if (id.startsWith('letter')) {
    el.classList.add('avatar-letter');
    el.textContent = initial(user?.username);
  } else {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 40 40');
    for (const [tag, attrs] of PICTURES[id]) {
      const shape = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) shape.setAttribute(k, String(v));
      svg.append(shape);
    }
    el.append(svg);
  }
  return el;
}

// The first letter or digit of a username, as a capital (usernames can start with _).
function initial(username) {
  const ch = String(username || '?').replace(/^_+/, '')[0] || '?';
  return ch.toUpperCase();
}
