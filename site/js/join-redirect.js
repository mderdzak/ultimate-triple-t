// join.html?code=123456 -> the game's join screen (index.html?join=123456). Only a 6-digit code is
// passed on, so the link can't be bent into sending people anywhere else.
(function () {
  var code = new URLSearchParams(location.search).get('code');
  location.replace(code && /^\d{6}$/.test(code) ? './?join=' + code : './');
})();
