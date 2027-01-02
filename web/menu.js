// Phones: a menu button for the links the top bar has no room for. The links are the page's own; styles.css lays them out.
const nav = document.querySelector('.nav'), links = nav.querySelector('.nav__links'), button = document.createElement('button');
button.type = 'button';
button.className = 'nav__menu';
button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="nav__bars" d="M3 6h18M3 12h18M3 18h18"/><path class="nav__x" d="M5 5l14 14M19 5L5 19"/></svg>';
links.id ||= 'menu';
button.setAttribute('aria-controls', links.id);
button.setAttribute('aria-label', 'Menu');
function open(on) {
  nav.classList.toggle('nav--open', on);
  button.setAttribute('aria-expanded', on);
}
open(false);
links.before(button); // before the links, so the keyboard goes from the button into the menu
button.onclick = () => open(!nav.classList.contains('nav--open'));
links.addEventListener('click', (e) => { if (e.target.closest('a')) open(false); });
document.addEventListener('click', (e) => { if (!nav.contains(e.target)) open(false); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !nav.classList.contains('nav--open')) return;
  open(false);
  button.focus();
});
