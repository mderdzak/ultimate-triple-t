// "Download as App" (home screen): directions for adding the site to the Home Screen (iPhone,
// iPad) or the Dock (Mac), written for the device and browser being used. Shown only on Apple
// devices, and never inside the installed app itself. Where the browser can install the site in
// one click (Chrome and Edge on a Mac), the box offers that too.

const $ = (sel) => document.querySelector(sel);
const SVG_NS = 'http://www.w3.org/2000/svg';

function device() {
  const ua = navigator.userAgent;
  // iPadOS asks for desktop sites, so an iPad says "Macintosh"; it can be told apart by touch.
  const touchMac = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1;
  const kind = /iPhone|iPod/.test(ua) ? 'iphone' : /iPad/.test(ua) || touchMac ? 'ipad' : /Macintosh|Mac OS X/.test(ua) ? 'mac' : null;
  const browser = /EdgiOS|Edg\//.test(ua) ? 'edge'
    : /FxiOS|Firefox\//.test(ua) ? 'firefox'
      : /CriOS|Chrome\//.test(ua) ? 'chrome'
        : /Safari\//.test(ua) ? 'safari' : 'other';
  return { kind, browser };
}

const isInstalledApp = () => document.documentElement.classList.contains('is-app')
  || navigator.standalone === true
  || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);

// Small pictures of the buttons the steps mention.
function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'install-icon');
  svg.setAttribute('aria-hidden', 'true');
  const paths = {
    share: ['M12 3v12', 'M8 7l4-4 4 4', 'M6 11H5v10h14V11h-1'],
    plus: ['M4 4h16v16H4z', 'M12 8v8', 'M8 12h8'],
    dots: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
    install: ['M4 5h16v11H4z', 'M12 8v5', 'M9.5 10.5L12 13l2.5-2.5', 'M8 20h8'],
  }[name];
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

const b = (text) => { const el = document.createElement('strong'); el.textContent = text; return el; };

// The steps: each is a list of text and elements.
function directions({ kind, browser }) {
  const phone = kind === 'iphone' ? 'iPhone' : 'iPad';
  if (kind === 'iphone' || kind === 'ipad') {
    const open = ['Open ', b('Ultimate TTT'), ' from your Home Screen. You can turn on notifications from your account page there.'];
    if (browser === 'safari') {
      return {
        intro: `Add it to your ${phone}'s Home Screen: it opens full screen like any other app, and can tell you when a friend messages you.`,
        steps: [
          ['Tap the ', b('Share'), ' button ', icon('share'), kind === 'iphone' ? ' at the bottom of the screen. (Don\'t see it? Tap ' : ' at the top of the screen. (Don\'t see it? Tap ', icon('dots'), ' first.)'],
          ['Scroll down and tap ', b('Add to Home Screen'), ' ', icon('plus'), '.'],
          ['Tap ', b('Add'), ' in the top corner.'],
          open,
        ],
      };
    }
    if (browser === 'chrome') {
      return {
        intro: `Add it to your ${phone}'s Home Screen: it opens full screen like any other app.`,
        steps: [
          ['Tap the ', b('Share'), ' button ', icon('share'), ' at the top right, in the address bar.'],
          ['Tap ', b('Add to Home Screen'), ' (you may need to tap ', b('More'), ' first).'],
          ['Tap ', b('Add'), '.'],
          open,
        ],
      };
    }
    return {
      intro: `Add it to your ${phone}'s Home Screen: it opens full screen like any other app.`,
      steps: [
        ['Open your browser\'s menu ', icon('dots'), ' and tap ', b('Share'), ' ', icon('share'), '.'],
        ['Tap ', b('Add to Home Screen'), '.'],
        ['Tap ', b('Add'), '.'],
        open,
      ],
      note: "Not seeing Add to Home Screen? Open this site in Safari and tap Download as App there.",
    };
  }
  // Mac
  const after = ['Open ', b('Ultimate TTT'), ' from your Dock or Launchpad. It gets its own window.'];
  if (browser === 'safari') {
    return {
      intro: 'Add it to your Dock: it opens in its own window like any other app, and can notify you when a friend messages you.',
      steps: [
        ['In the menu bar at the top of the screen, click ', b('File'), ', then ', b('Add to Dock…')],
        ['Click ', b('Add'), '.'],
        after,
      ],
      note: 'Add to Dock needs macOS Sonoma (14) or later. On an older Mac, use Chrome instead.',
    };
  }
  if (browser === 'chrome') {
    return {
      intro: 'Install it on your Mac: it opens in its own window like any other app.',
      steps: [
        ['Click the install icon ', icon('install'), ' at the right end of the address bar. Or open the ', icon('dots'), ' menu, then ', b('Cast, save, and share'), ', then ', b('Install page as app…')],
        ['Click ', b('Install'), '.'],
        after,
      ],
      oneClick: true,
    };
  }
  if (browser === 'edge') {
    return {
      intro: 'Install it on your Mac: it opens in its own window like any other app.',
      steps: [
        ['Open the ', icon('dots'), ' menu, then ', b('Apps'), ', then ', b('Install this site as an app'), '.'],
        ['Click ', b('Install'), '.'],
        after,
      ],
      oneClick: true,
    };
  }
  return {
    intro: "This browser can't add websites as apps.",
    steps: [
      ['Open ', b(location.host || 'this site'), ' in ', b('Safari'), ' or ', b('Chrome'), '.'],
      ['Click ', b('Download as App'), ' there and follow the steps.'],
    ],
  };
}

// Chrome and Edge can install in one click; they say so with this event.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  $('#install-now').hidden = false;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('#install-app').hidden = true;
  $('#install-dialog').close?.();
});

export function initInstall() {
  const button = $('#install-app');
  const dialog = $('#install-dialog');
  const info = device();
  if (!button || !dialog || !info.kind || isInstalledApp() || typeof dialog.showModal !== 'function') return;
  button.hidden = false;

  button.addEventListener('click', () => {
    const d = directions(info);
    $('#install-intro').textContent = d.intro;
    const list = $('#install-steps');
    list.replaceChildren();
    for (const step of d.steps) {
      const li = document.createElement('li');
      li.append(...step);
      list.append(li);
    }
    $('#install-note').hidden = !d.note;
    $('#install-note').textContent = d.note || '';
    $('#install-now').hidden = !(d.oneClick && installPrompt);
    dialog.showModal();
  });

  $('#install-close').addEventListener('click', () => dialog.close());
  // A tap on the dimmed background closes it too.
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  $('#install-now').addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => {});
    installPrompt = null;
    $('#install-now').hidden = true;
  });
}
