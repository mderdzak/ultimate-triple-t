// The offline screen (offline.html): "Try again" reloads the game, and so does the connection
// coming back by itself. (A plain link to the same address doesn't reliably leave this screen.)
(function () {
  function retry() { location.replace(new URL('./', location.href).href); }
  var button = document.getElementById('retry');
  if (button) button.addEventListener('click', function (e) { e.preventDefault(); retry(); });
  window.addEventListener('online', retry);
})();
