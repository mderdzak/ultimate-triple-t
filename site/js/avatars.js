// Profile pictures. No uploads: players pick one of these, drawn here as SVG in the site's own
// colours (so they follow light and dark mode), or a letter (the first of their username) in the
// site's serif. Used by the site, and the server imports AVATAR_IDS to check a choice.

// The default first: everyone starts with their letter on gold.
export const AVATAR_IDS = [
  'letter', 'letter-red', 'letter-blue', 'letter-ink',
  'x', 'o', 'board', 'crown', 'star', 'bolt', 'heart', 'moon',
];
export const DEFAULT_AVATAR = 'letter';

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
};

// Each picture: a 40 × 40 drawing on its round background. Colours are CSS variables, set with
// style (SVG attributes can't use var()).
const PICTURES = {
  x: `<path d="M13 13l14 14M27 13L13 27" style="stroke:var(--x)" stroke-width="4.5" stroke-linecap="round" fill="none"/>`,
  o: `<circle cx="20" cy="20" r="8.5" style="stroke:var(--o)" stroke-width="4.5" fill="none"/>`,
  board: `
    <g style="fill:var(--bg)">
      <rect x="9" y="9" width="6.5" height="6.5" rx="1.5"/><rect x="16.75" y="9" width="6.5" height="6.5" rx="1.5"/><rect x="24.5" y="9" width="6.5" height="6.5" rx="1.5"/>
      <rect x="9" y="16.75" width="6.5" height="6.5" rx="1.5"/><rect x="16.75" y="16.75" width="6.5" height="6.5" rx="1.5"/><rect x="24.5" y="16.75" width="6.5" height="6.5" rx="1.5"/>
      <rect x="9" y="24.5" width="6.5" height="6.5" rx="1.5"/><rect x="16.75" y="24.5" width="6.5" height="6.5" rx="1.5"/><rect x="24.5" y="24.5" width="6.5" height="6.5" rx="1.5"/>
    </g>
    <path d="M10.6 10.6l3.3 3.3M13.9 10.6l-3.3 3.3M26.1 26.1l3.3 3.3M29.4 26.1l-3.3 3.3" style="stroke:var(--x)" stroke-width="1.6" stroke-linecap="round"/>
    <circle cx="20" cy="20" r="1.9" style="stroke:var(--o)" stroke-width="1.6" fill="none"/>
    <circle cx="27.75" cy="12.25" r="1.9" style="stroke:var(--o)" stroke-width="1.6" fill="none"/>
    <circle cx="12.25" cy="27.75" r="1.9" style="stroke:var(--o)" stroke-width="1.6" fill="none"/>
    <path d="M12.25 27.75L27.75 12.25" style="stroke:var(--play)" stroke-width="1.8" stroke-linecap="round" opacity=".9"/>`,
  crown: `<path d="M11 26.5L9.5 14l6 5 4.5-8 4.5 8 6-5-1.5 12.5z" style="fill:var(--play);stroke:var(--ink)" stroke-width="1.6" stroke-linejoin="round"/>
    <path d="M11.5 29.5h17" style="stroke:var(--ink)" stroke-width="1.8" stroke-linecap="round"/>`,
  star: `<path d="M20 9.5l3.1 6.6 7.2.9-5.3 5 1.4 7.1L20 25.6l-6.4 3.5 1.4-7.1-5.3-5 7.2-.9z" style="fill:var(--play)" stroke-linejoin="round"/>`,
  bolt: `<path d="M22.5 8.5L12.5 22h7l-2 9.5 10-13.5h-7z" style="fill:var(--o)" stroke-linejoin="round"/>`,
  heart: `<path d="M20 29.5s-9.5-5.6-9.5-12.1a5.2 5.2 0 0 1 9.5-2.9 5.2 5.2 0 0 1 9.5 2.9c0 6.5-9.5 12.1-9.5 12.1z" style="fill:var(--x)"/>`,
  moon: `<path d="M26.5 25.5A9.5 9.5 0 0 1 16.2 10a9.8 9.8 0 1 0 13.6 13.1 9.4 9.4 0 0 1-3.3 2.4z" style="fill:var(--play)"/>`,
};

const SVG_NS = 'http://www.w3.org/2000/svg';

// A round profile picture for `user` ({ username, avatar }). size: CSS length (e.g. '28px').
export function avatarEl(user, size = '28px') {
  const id = AVATAR_IDS.includes(user?.avatar) ? user.avatar : DEFAULT_AVATAR;
  const el = document.createElement('span');
  el.className = `avatar avatar-${id}`;
  el.style.setProperty('--size', size);
  el.setAttribute('aria-hidden', 'true');
  if (id.startsWith('letter')) {
    el.classList.add('avatar-letter');
    el.textContent = initial(user?.username);
  } else {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 40 40');
    svg.innerHTML = PICTURES[id];
    el.append(svg);
  }
  return el;
}

// The first letter or digit of a username, as a capital (usernames can start with _).
function initial(username) {
  const ch = String(username || '?').replace(/^_+/, '')[0] || '?';
  return ch.toUpperCase();
}
