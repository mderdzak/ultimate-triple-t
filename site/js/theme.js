// Appearance: Light Mode, Dark Mode, or System (follow the phone or computer, and change with it).
// Loaded in <head> (not as an inline script, so the page's Content-Security-Policy can forbid
// inline scripts) so the right colours are there before anything is drawn. The choice is made on
// Settings (name="theme-mode" buttons) and remembered on this device. Logged in, it's also saved
// to the account and kept the same on every device (js/social.js: the 'utt-theme-change' event
// goes up, and window.uttTheme.set() applies what another device chose).
(function () {
  var root = document.documentElement;
  var KEY = 'theme'; // 'light' | 'dark'; nothing saved means System
  var systemDark = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;

  function savedMode() {
    var t = null;
    try { t = localStorage.getItem(KEY); } catch (e) {}
    return t === 'light' || t === 'dark' ? t : 'system';
  }
  function resolve(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return systemDark && systemDark.matches ? 'dark' : 'light';
  }

  // The installed app's status bar (and the browser's toolbar on phones) takes its colour from
  // <meta name="theme-color">. Those tags follow the system setting; this makes them follow the
  // theme actually shown.
  var COLORS = { light: '#f6f4ef', dark: '#15140f' };
  function syncThemeColor(theme) {
    var tags = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < tags.length; i++) {
      tags[i].setAttribute('content', COLORS[theme] || COLORS.light);
      tags[i].removeAttribute('media');
    }
    // And tell the iPhone, iPad or computer whether the page is light or dark, so what it draws
    // itself around the page (on iPad, the window's edges) matches instead of staying white.
    var scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) scheme.setAttribute('content', theme === 'dark' ? 'dark' : 'light');
    // The bar at the top of the installed app on iPad takes its colour from the app's manifest,
    // which can only hold one colour. So there are two: manifest.webmanifest (light) and
    // manifest-dark.webmanifest, and the page points to the one for the theme it's showing.
    var manifest = document.querySelector('link[rel="manifest"]');
    if (manifest) manifest.setAttribute('href', theme === 'dark' ? 'manifest-dark.webmanifest' : 'manifest.webmanifest');
  }

  // Switching between light and dark fades the theme's colours instead of flipping them all at
  // once (css/style.css, "theme-fading"). The fade is only switched on for the moment of the
  // change, and switched off once the colours have finished fading (not on a fixed timer: on a
  // busy page or a slower phone the fade can start a little late, and switching it off early
  // would make the colours jump to the end).
  var FADE_MS = 300; // keep in sync with --theme-fade in css/style.css
  var fadeRun = 0;
  function fadeColours() {
    var run = ++fadeRun;
    var stop = function () { if (run === fadeRun) root.classList.remove('theme-fading'); };
    var fades = [];
    try {
      // Asking for the page's animations also makes the browser start the fade right now.
      fades = root.getAnimations().filter(function (a) {
        return typeof CSSTransition !== 'undefined' && a instanceof CSSTransition;
      });
    } catch (e) {}
    if (fades.length && window.Promise) {
      Promise.all(fades.map(function (a) { return a.finished.catch(function () {}); })).then(stop);
      setTimeout(stop, 3000); // just in case one never reports that it's done
    } else {
      setTimeout(stop, FADE_MS + 200); // older browsers: wait a little longer than the fade
    }
  }

  function apply(mode, fade) {
    var theme = resolve(mode);
    var fading = fade && root.dataset.theme && root.dataset.theme !== theme;
    if (fading) root.classList.add('theme-fading');
    root.dataset.theme = theme;
    syncThemeColor(theme);
    if (fading) fadeColours();
  }
  apply(savedMode()); // opening the page: the right colours straight away, no fade

  // System: follow the device when it switches (for example at sunset).
  function onSystemChange() {
    if (savedMode() !== 'system') return;
    apply('system', true);
    if (isIPadApp) reloadWhenFree(); // the iPad app's top bar (below)
  }
  if (systemDark) {
    if (systemDark.addEventListener) systemDark.addEventListener('change', onSystemChange);
    else if (systemDark.addListener) systemDark.addListener(onSystemChange);
  }

  // Opened from the Home Screen / Dock as an installed app (css/style.css, "Installed app").
  if (navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)) {
    root.classList.add('is-app');
    // Only the installed app reaches the screen's very edges (and pads itself clear of the notch,
    // rounded corners and home bar: css/style.css). In a browser the page stays inside the
    // browser's bars, as it always has.
    var viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) viewport.setAttribute('content', 'width=device-width, initial-scale=1, viewport-fit=cover');
    // The page is at least as tall as the screen, so the credit line sits at the bottom. In the
    // installed app on iPhone, CSS's screen-height units can come out taller than what's actually
    // visible, which made the page scroll just to reveal that line. Use the real visible height.
    var setAppHeight = function () { root.style.setProperty('--app-height', window.innerHeight + 'px'); };
    setAppHeight();
    window.addEventListener('resize', setAppHeight);
    window.addEventListener('orientationchange', function () { setTimeout(setAppHeight, 300); });
    document.addEventListener('DOMContentLoaded', setAppHeight);
  }

  function remember(mode) {
    try {
      if (mode === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, mode);
    } catch (err) {}
    apply(mode, true);
  }
  function tickPicker() {
    var choices = document.querySelectorAll('input[name="theme-mode"]');
    var current = savedMode();
    for (var i = 0; i < choices.length; i++) choices[i].checked = choices[i].value === current;
  }

  // For the account (js/social.js): what's chosen here, and applying another device's choice.
  window.uttTheme = {
    mode: savedMode,
    set: function (mode) {
      if (mode !== 'light' && mode !== 'dark' && mode !== 'system') return;
      if (mode === savedMode()) return;
      remember(mode);
      tickPicker();
    },
  };

  // The installed app on iPad: the bar at the top of the window only takes its colour (from the
  // manifest, above) when the app opens, so switching theme left it the old colour until the app
  // was closed and opened again. So when the look changes, the app quietly reloads itself and
  // comes back to the same screen (js/social.js) with the bar in the right colour.
  //   - You pick a different look in Settings: it waits until you've stopped choosing (sliding
  //     across the picker changes the look as you go) and your finger is off the screen, and
  //     until the choice has been saved to your account (so the reload can't bring back the old
  //     one).
  //   - On System, the iPad switches between light and dark (you change it, or at sunset): it
  //     reloads straight away if that interrupts nothing, otherwise as soon as it doesn't: not
  //     during a game, a replay, joining, logging in or a conversation, not with a pop-up open,
  //     and not while you're typing. Leaving the app (Home Screen, another app) counts as free:
  //     it's fresh when you come back, and a game you were in opens again by itself.
  //   - A change made on another of your devices waits for the next open.
  // iPhone and computers don't need this: their bar is the page itself.
  var isIPadApp = navigator.standalone === true &&
    (/iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
  var openedAs = root.dataset.theme; // the colour the bar took when the app opened
  var pressing = false;
  var reloadTimer = null;
  var BUSY_SCREENS = ['game', 'replay', 'join', 'login', 'forgot', 'dm'];
  function currentScreen() {
    var s = document.querySelector('.screen:not([hidden])');
    return s ? s.id.replace('screen-', '') : '';
  }
  function busy() {
    if (document.hidden) return false; // not on screen: nothing to interrupt
    if (pressing) return true;
    if (BUSY_SCREENS.indexOf(currentScreen()) !== -1) return true;
    if (document.querySelector('dialog[open]')) return true;
    var f = document.activeElement;
    return Boolean(f && (f.tagName === 'INPUT' || f.tagName === 'TEXTAREA') && f.value);
  }
  function reloadNow() {
    try { sessionStorage.setItem('utt-reopen', currentScreen()); } catch (e) {}
    location.reload();
  }
  function reloadForBar() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(function () {
      if (pressing) return reloadForBar(); // still dragging the picker: wait
      if (root.dataset.theme === openedAs) return; // back to the colour the bar already has
      var saving = window.uttThemeSaving;
      if (saving && saving.then && window.Promise) {
        Promise.race([saving.catch(function () {}), new Promise(function (r) { setTimeout(r, 4000); })]).then(reloadNow);
      } else reloadNow();
    }, 1200);
  }
  function reloadWhenFree() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(function () {
      if (root.dataset.theme === openedAs) return; // switched back: the bar is right already
      if (busy()) return reloadWhenFree(); // look again in a moment
      reloadNow();
    }, 1000);
  }
  if (isIPadApp) {
    // Leaving the app while a reload is waiting: do it now, so it's ready when you come back.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden && root.dataset.theme !== openedAs && savedMode() === 'system') reloadNow();
    });
  }
  if (isIPadApp) {
    document.addEventListener('pointerdown', function () { pressing = true; }, true);
    document.addEventListener('pointerup', function () { pressing = false; }, true);
    document.addEventListener('pointercancel', function () { pressing = false; }, true);
  }

  // The Light Mode / Dark Mode / System picker in Settings.
  document.addEventListener('DOMContentLoaded', function () {
    tickPicker();
    var choices = document.querySelectorAll('input[name="theme-mode"]');
    for (var i = 0; i < choices.length; i++) {
      choices[i].addEventListener('change', function (e) {
        remember(e.target.value);
        document.dispatchEvent(new CustomEvent('utt-theme-change', { detail: e.target.value }));
        if (isIPadApp) reloadForBar();
      });
    }
  });
})();
