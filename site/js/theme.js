// Light or dark: the saved choice, or the system's. Loaded in <head> (not as an inline script, so
// the page's Content-Security-Policy can forbid inline scripts) so the right colours are there
// before anything is drawn. The round button in the corner switches and remembers.
(function () {
  var root = document.documentElement;
  var t = null;
  try { t = localStorage.getItem('theme'); } catch (e) {}
  if (t !== 'light' && t !== 'dark') t = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  root.dataset.theme = t;

  // Opened from the Home Screen / Dock as an installed app (css/style.css, "Installed app").
  if (navigator.standalone === true || (window.matchMedia && matchMedia('(display-mode: standalone)').matches)) {
    root.classList.add('is-app');
    // Only the installed app reaches the screen's very edges (and pads itself clear of the notch,
    // rounded corners and home bar: css/style.css). In a browser the page stays inside the
    // browser's bars, as it always has.
    var viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) viewport.setAttribute('content', 'width=device-width, initial-scale=1, viewport-fit=cover');
  }

  // The installed app's status bar (and the browser's toolbar on phones) takes its colour from
  // <meta name="theme-color">. Those tags follow the system setting; this makes them follow the
  // theme actually shown, which the button can change.
  var COLORS = { light: '#f6f4ef', dark: '#15140f' };
  function syncThemeColor(theme) {
    var tags = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < tags.length; i++) {
      tags[i].setAttribute('content', COLORS[theme] || COLORS.light);
      tags[i].removeAttribute('media');
    }
  }
  syncThemeColor(t);

  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('theme-toggle');
    if (!btn) return;
    var labels = { light: 'Light mode', dark: 'Dark mode' };
    var next = { light: 'dark', dark: 'light' };
    function current() { return root.dataset.theme === 'dark' ? 'dark' : 'light'; }
    function render() {
      var s = current();
      btn.dataset.state = s;
      btn.setAttribute('aria-label', labels[s] + ' (click to change)');
      btn.title = labels[s];
    }
    btn.addEventListener('click', function () {
      var c = next[current()];
      root.dataset.theme = c;
      try { localStorage.setItem('theme', c); } catch (e) {}
      syncThemeColor(c);
      render();
    });
    render();
  });
})();
