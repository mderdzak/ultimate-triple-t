// Google Analytics (GA4, measurement ID below): how many people visit, which screens they use, and
// sign-ups, logins and games started. Loaded in <head> on the game and the privacy page.
//
// What it never sends: usernames, emails, game codes, messages or anything typed. Page addresses
// are sent without anything after "?" or "#" (those can hold a game code or a friend's name), and
// each screen of the game counts as its own page ("/home", "/game", "/settings"...).
//
// It doesn't load at all:
//   - on localhost (testing on your own computer), so tests aren't counted
//   - for visitors whose browser sends Global Privacy Control (a "don't sell or share my data"
//     setting some browsers and privacy extensions have)
//
// The site's security policy (site/_headers) only lets Google's tag script and Google Analytics'
// own addresses in. Trusted Types: the "utt-ga" policy makes exactly one script address, Google's
// tag for this ID; the "default" policy lets Google's script load further pieces only from
// www.googletagmanager.com, and nothing can turn text into HTML or script.
(function () {
  var ID = 'G-9ETZZ5GYFS';
  var TAG_URL = 'https://www.googletagmanager.com/gtag/js?id=' + ID;
  var TITLE = 'Ultimate Tic Tac Toe';

  var local = ['localhost', '127.0.0.1'].indexOf(location.hostname) !== -1;
  var optedOut = navigator.globalPrivacyControl === true;
  var enabled = !local && !optedOut;

  window.dataLayer = window.dataLayer || [];
  function gtag() { window.dataLayer.push(arguments); }

  // What the rest of the site calls (js/app.js, js/social.js). Does nothing when not enabled.
  window.uttAnalytics = {
    // A screen of the game was shown: 'home', 'game', 'settings'...
    screen: function (name) {
      if (!enabled || !/^[a-z-]{1,30}$/.test(name)) return;
      gtag('event', 'page_view', { page_title: TITLE + ': ' + name, page_location: location.origin + '/' + name });
    },
    // Something happened: 'sign_up', 'login', 'start_game', 'join_game'. No personal details.
    event: function (name, params) {
      if (!enabled || !/^[a-z_]{1,40}$/.test(name)) return;
      gtag('event', name, params || {});
    },
  };
  if (!enabled) return;

  var tagUrl = TAG_URL;
  if (window.trustedTypes && window.trustedTypes.createPolicy) {
    var ga = window.trustedTypes.createPolicy('utt-ga', {
      createScriptURL: function (url) {
        if (url !== TAG_URL) throw new TypeError('Only the Google Analytics tag may be loaded');
        return url;
      },
    });
    tagUrl = ga.createScriptURL(TAG_URL);
    // Google's script adds pieces of itself the plain way. Only its own address is allowed.
    try {
      window.trustedTypes.createPolicy('default', {
        createScriptURL: function (url) {
          var u = new URL(url, location.href);
          if (u.protocol === 'https:' && u.hostname === 'www.googletagmanager.com') return url;
          throw new TypeError('Blocked a script address');
        },
      });
    } catch (e) {}
  }

  gtag('js', new Date());
  gtag('set', 'user_properties', {
    display_mode: document.documentElement.classList.contains('is-app') ? 'installed_app' : 'browser',
  });
  gtag('config', ID, {
    page_location: location.origin + location.pathname,
    page_title: TITLE,
    page_referrer: '', // the site never tells others where you came from; this keeps it the same
  });

  var script = document.createElement('script');
  script.async = true;
  script.src = tagUrl;
  document.head.appendChild(script);
})();
