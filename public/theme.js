(function () {
  var p = 'auto';
  try { p = localStorage.getItem('theme') || 'auto'; } catch (e) {}
  var dark = p === 'dark' || (p === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
