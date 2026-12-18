// Small fixed bar telling visitors this is an interactive demo, with a reset button.
(function () {
  var bar = document.createElement('div');
  bar.className = 'demo-bar';
  bar.innerHTML =
    '<span class="demo-dot"></span>' +
    '<span class="demo-text"><strong>Interactive demo</strong> · sample data, AI steps simulated · your changes stay in this browser</span>' +
    '<button type="button" class="demo-reset" title="Restore the original sample data">Reset demo</button>' +
    '<button type="button" class="demo-hide" aria-label="Hide this bar">×</button>';
  document.body.appendChild(bar);
  bar.querySelector('.demo-reset').addEventListener('click', function () {
    if (confirm('Reset the demo to its original sample data?')) window.resetReguPilotDemo();
  });
  bar.querySelector('.demo-hide').addEventListener('click', function () { bar.classList.add('demo-bar-min'); });
  bar.addEventListener('click', function (e) {
    if (bar.classList.contains('demo-bar-min') && e.target === bar) bar.classList.remove('demo-bar-min');
  });

  // No login screen in the demo: start signed in as the demo Compliance Officer
  // and open straight on the landing page (what the real app shows after login).
  document.addEventListener('DOMContentLoaded', function () {
    currentUser = { user_id: 1, username: 'Alex Tan', email: 'officer@example.com', role: 'Compliance Officer' };
    document.getElementById('headerUserBadge').textContent = currentUser.username + ' (' + currentUser.role + ')';
    showHomePage();
    updateSidebarBadges();
    updateLastSynced();
    loadDarkModePreference();
  });

  // Phones and small tablets: the Menu button slides the sidebar in and out over the page.
  var small = window.matchMedia('(max-width: 768px)');
  var backdrop = document.createElement('div');
  backdrop.className = 'demo-backdrop';
  document.body.appendChild(backdrop);
  function closeMenu() {
    var sb = document.querySelector('.sidebar');
    if (sb) sb.classList.remove('mobile-open');
    backdrop.classList.remove('show');
  }
  var desktopToggle = window.toggleSidebar;
  window.toggleSidebar = function () {
    if (!small.matches) return desktopToggle();
    var sb = document.querySelector('.sidebar');
    var open = sb.classList.toggle('mobile-open');
    backdrop.classList.toggle('show', open);
  };
  backdrop.addEventListener('click', closeMenu);
  document.addEventListener('click', function (e) {
    if (small.matches && e.target.closest && e.target.closest('.sidebar .nav-link')) closeMenu();
  });
  small.addEventListener('change', closeMenu);
})();
