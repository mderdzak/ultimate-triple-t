// Light or dark: the saved choice, or the system's. Loaded in <head> (not as an inline script, so
// the page's Content-Security-Policy can forbid inline scripts) so the right colours are there
// before anything is drawn. The round button in the corner switches and remembers.
(function () {
  var root = document.documentElement;
  var t = null;
  try { t = localStorage.getItem('theme'); } catch (e) {}
  if (t !== 'light' && t !== 'dark') t = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  root.dataset.theme = t;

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
      render();
    });
    render();
  });
})();
