// "What's new": after an update, a pop-up lists what it added, once. The footer says which
// update you're on ("Updated 22 Nov 2026"), and tapping that shows the list again.
//
// Every update that changes something players can see adds an entry at the TOP of RELEASES (see
// CLAUDE.md), and bumps this file's ?v= in js/app.js so phones fetch the new list.
//   id     unique, never reused: the date, plus .2, .3... for a second update the same day
//   date   'YYYY-MM-DD', shown as "Updated 22 Nov 2026"
//   items  [title, description] pairs, in plain words

export const RELEASES = [
  {
    id: '2026-11-24.8',
    date: '2026-11-24',
    items: [
      ['Add a bio when you sign up', 'Creating an account now has a box for your bio, above the profile pictures, so other players can see a line about you straight away. It\'s optional, and you can change it later on your account page.'],
    ],
  },
  {
    id: '2026-11-24.7',
    date: '2026-11-24',
    items: [
      ['Sharp buttons at the top again', 'In the iPhone and iPad app, the buttons at the top of the screen are no longer blurred by the band under the clock and battery. That blur had come back after in-app notifications were added.'],
    ],
  },
  {
    id: '2026-11-24.6',
    date: '2026-11-24',
    items: [
      ['No automatic friend request', 'New accounts no longer get a friend request from derdzakistan straight away. You can still find and add anyone from the Friends screen.'],
    ],
  },
  {
    id: '2026-11-24.5',
    date: '2026-11-24',
    items: [
      ['Tidier player search', 'On the Friends screen, the list of players now only opens when you tap the search box, right under it, and closes when you tap anywhere else. With nothing typed it shows everyone you can add; type to narrow it down.'],
      ['Only players you can add', 'The search list no longer shows your friends, players you\'ve sent a request to, or players who sent you one (they\'re in your requests).'],
    ],
  },
  {
    id: '2026-11-24.4',
    date: '2026-11-24',
    items: [
      ['Notifications reminder', 'The first time you open the app from your Home Screen, Dock or app list, it offers to turn on notifications, so you hear about messages, friend requests and your turn even when the app is closed. If you\'re not logged in yet, it asks again once you are.'],
    ],
  },
  {
    id: '2026-11-24.3',
    date: '2026-11-24',
    items: [
      ['Player profiles', 'Tap a player in Friends, search, Top players or at the top of your messages to see their profile: their picture, bio, rating and record, with a button to add them as a friend (or message them if you already are).'],
      ['Write a bio', 'On your account page, tap "Add a bio" under your name to write a line about yourself (up to 100 characters). Other players see it on your profile.'],
    ],
  },
  {
    id: '2026-11-24.2',
    date: '2026-11-24',
    items: [
      ['See every player', 'Open Friends and, before you type anything, the list under the search box shows every player from A to Z. Scroll down it to see more, and tap someone to send them a friend request.'],
    ],
  },
  {
    id: '2026-11-24',
    date: '2026-11-24',
    items: [
      ['A hello from the creator', 'New accounts get a friend request from derdzakistan, who made this site. Accept it to play or message them, or decline it like any other request.'],
      ['Site creator label', 'derdzakistan now has a small "site creator" note by their name in friends, search, messages, games and Top players.'],
    ],
  },
  {
    // Everything from 22 and 23 Nov 2026 in one list; "Updated 23 Nov 2026" at the bottom shows all
    // of it. Each update that adds to it gets a new id, so the pop-up shows again once.
    id: '2026-11-23.18',
    date: '2026-11-23',
    items: [
      // The app
      ['Always the latest version', 'The Mac app no longer opens on an old version every other time. Reopening the app always loads the latest version, and if an old copy ever does show, the app notices and reloads itself straight away.'],
      ['"No connection" screen fixed', 'In Safari and the Mac and iPhone apps, opening the app with no connection shows the "No connection" screen again, instead of an error.'],
      // Profile pictures
      ['Your picture shows straight away', 'When you open the app, your profile picture appears at once, instead of briefly showing your letter first.'],
      // Notifications
      ['In-app notifications', 'While you\'re using the app or the website, a friend\'s message or game invitation, a friend request, a friend waiting to play, and moves in your other games drop in from the top of the screen, like a notification. Tap one to go there, or swipe it up to close it.'],
      ['Notifications fixed', 'Logging into another account on a device no longer switches its notifications off, and each device gets notified whenever the app isn\'t open on that device. Settings has a "Send a test notification" button that tells you if something\'s wrong.'],
      ['Notifications stay on', 'Once you turn notifications on for a device, they stay on until you turn them off in Settings. Logging out, switching accounts, or your phone renewing its notification address no longer switches them off.'],
      ['Notifications come straight away', 'With the app in the background, your phone locked or the tab hidden, you now get notified right away, instead of only once the app had fully closed.'],
      // Accounts
      ['Recovery email', 'New accounts need a recovery email. We email you a 6-digit code to check it\'s yours before the account is made, and each email can only be used by one account.'],
      ['Forgot your username or password?', 'Tap it on the login screen and we\'ll email you your username and a code to choose a new password.'],
      ['Taken emails are caught straight away', 'When you create an account, you\'re told at once if the recovery email is already used by another account, just like a taken username.'],
      ['Already have an account?', 'Add a recovery email in Settings, so a forgotten password can be reset. You\'ll get a reminder until you do.'],
      ['Settings', 'A new gear button at the top (and a Settings button on your account page) opens Appearance, Notifications, Change password, Recovery email, Your data and devices, Delete account and Log out. Your account page keeps your picture, stats and game history.'],
      ['Change your recovery email', 'In Settings, under Change password. You\'ll need your password and a code sent to the new address, and your old address is told about the change.'],
      ['Tap again to go home', 'On the Friends screen, your account or Settings, tapping that same button at the top takes you back to the home screen.'],
      ['Pick your picture when you sign up', 'Creating an account lets you choose your profile picture straight away. You can still change it on your account page.'],
      ['Usernames can\'t be copied', 'Nobody can take a username that\'s already taken, whatever the capitals: if there\'s a "Mike", nobody else can be "mike" or "MIKE", but a similar one like "M1ke" is fine. Players who aren\'t logged in can\'t play under someone\'s username either.'],
      // Playing
      ['Play several games at once', 'Tap × at the top of a game to go back to the home screen. The game keeps going, and "Your games" on the home screen lists every game you\'re playing, with the ones where it\'s your move first.'],
      ['Pop-ups for your other games', 'When your opponent moves, joins, offers a draw, sends a message or the game ends while you\'re somewhere else in the app, a pop-up at the top of the screen tells you, with a button to go to that game.'],
      ['Notifications open the right game', 'Tapping a "your turn" notification opens that game.'],
      ['Look back through the moves', 'Use the slider under the board to step back through the moves of a game that\'s still going. ← and → work too when it isn\'t your turn.'],
      ['Your opponent names themselves', 'When you start a game you no longer type your opponent\'s name. Whoever joins plays under their username if they\'re logged in, or types their own name if they aren\'t.'],
      ['"Friend" or "Open seat" until they join', 'A game for a friend shows "Friend" in the opponent\'s spot (or the name of the friend you invited), and a game for anyone shows "Open seat", until someone joins.'],
      ['Invite a friend from the start screen', 'Logged in, you can pick one of your friends to invite when you start a game: tap their card (with their picture and whether they\'re online). Only they can join it.'],
      ['Nobody moves before both are in', 'The board stays locked until your opponent has joined.'],
      ['No playing against yourself', 'You can\'t join your own game, whether you\'re logged in or not: the join screen tells you before you try.'],
      ['Logged in? You join as yourself', 'The join screen shows "Joining as" with your username, and there\'s no name to type.'],
      ['Guest names are checked as you type', 'Without an account, if the name you type is someone\'s username (in any capitals), you\'re told straight away, so you can pick another or log in.'],
      ['Games are friendly unless you choose rated', 'New games start unrated. Tick "Rated game" when you start one if you want ratings to change.'],
      ['Rated games are for logged-in players', 'Players who aren\'t logged in can\'t join a rated game. The join screen and the lobby tell them to log in first.'],
      ['See when someone is typing', 'In your messages with a friend and in a game\'s chat, "… is typing" shows while the other person writes. Your friends list shows "typing…" beside a friend who\'s writing to you.'],
      // How it looks
      ['Sharp buttons at the top', 'In the app on iPhone and iPad, the buttons at the top of the screen no longer look blurry. They sit a little lower, clear of the blur iOS adds under the clock and battery.'],
      ['Better sideways', 'Turn your phone sideways during a game and the whole board fits on the screen, with the names, buttons, chat and How to play beside it. The home screen is laid out side by side too.'],
      ['Screens open at the top', 'Opening a game or another screen starts at the top, instead of where the last screen was scrolled to.'],
      ['This list fits the screen', 'In the app on iPhone, this list now fits on the screen, and "Got it" stays at the bottom while you scroll.'],
      ['Visit statistics', 'The site now counts visits and which screens are used, with Google Analytics. It never sends your username, email, messages or game codes. Details are on the Privacy page.'],
      ['Updates show up properly', 'Right after an update, the app could keep an older copy of a file, so a screen looked broken (the friend cards on the start screen). It now checks its saved files each time it opens and fixes them by itself.'],
      ['What\'s new', 'This pop-up: after each update it shows what\'s new. Tap "Updated …" at the bottom of the page to see it again.'],
    ],
  },
];

const SEEN_KEY = 'utt-seen-update';
// Signs this device has used the game before (a brand-new visitor gets no "what's new").
const RETURNING_KEYS = ['utt-auth', 'utt-games', 'utt-focus', 'utt-session', 'theme'];

const $ = (sel) => document.querySelector(sel);

function formatDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function get(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function markSeen() {
  try { localStorage.setItem(SEEN_KEY, RELEASES[0].id); } catch {}
}

// The updates to show: everything newer than the last one seen (or just the latest).
function render(releases) {
  const box = $('#whatsnew-list');
  box.replaceChildren();
  for (const r of releases) {
    if (releases.length > 1) {
      const h = document.createElement('h3');
      h.className = 'whatsnew-date';
      h.textContent = formatDate(r.date);
      box.append(h);
    }
    const ul = document.createElement('ul');
    ul.className = 'whatsnew-items';
    for (const [title, text] of r.items) {
      const li = document.createElement('li');
      const t = document.createElement('strong');
      t.textContent = title;
      const p = document.createElement('span');
      p.textContent = text;
      li.append(t, p);
      ul.append(li);
    }
    box.append(ul);
  }
  $('#whatsnew-version').textContent = `Updated ${formatDate(RELEASES[0].date)}. You're on the latest version.`;
}

function open(releases) {
  const dialog = $('#whatsnew');
  render(releases);
  if (dialog.open) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  // Opening it focuses "Got it" at the bottom, which scrolls a long list to its end: start at the top.
  dialog.scrollTop = 0;
  requestAnimationFrame(() => { dialog.scrollTop = 0; });
}

export function initWhatsNew() {
  const latest = RELEASES[0];
  const dialog = $('#whatsnew');
  const link = $('#version-link');
  link.textContent = `Updated ${formatDate(latest.date)}`;
  link.addEventListener('click', () => open([latest]));
  $('#whatsnew-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', markSeen);
  // Tapping outside the box closes it.
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

  const seen = get(SEEN_KEY);
  if (seen === latest.id) return;
  if (!seen && !RETURNING_KEYS.some((k) => get(k) !== null)) { markSeen(); return; } // first visit
  const i = RELEASES.findIndex((r) => r.id === seen);
  const unseen = (i === -1 ? RELEASES.slice(0, 1) : RELEASES.slice(0, i)).slice(0, 5);
  // A moment after the page appears, unless another box (Download as App) is already open.
  setTimeout(() => { if (!document.querySelector('dialog[open]')) open(unseen); }, 700);
}
