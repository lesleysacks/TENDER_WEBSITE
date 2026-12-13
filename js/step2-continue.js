/*
 * Step 2 stops after the price. "Continue" opens packaging and delivery (both optional),
 * and the "Save and continue" button below them takes the visitor on to their contact details.
 */
(() => {
  'use strict';
  const open = document.querySelector('[data-step2-more-open]');
  const more = document.querySelector('[data-step2-more]');
  const bar = document.querySelector('[data-step2-continue]');
  if (!open || !more) return;

  function reveal(scroll) {
    more.hidden = false;
    open.setAttribute('aria-expanded', 'true');
    if (bar) bar.hidden = true;
    if (!scroll) return;
    const target = more.querySelector('#pack-title');
    if (target) {
      target.setAttribute('tabindex', '-1');
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      target.focus({ preventScroll: true });
    }
  }

  open.addEventListener('click', () => reveal(true));
  // A restored draft (or a deep link) that already holds packaging/delivery answers opens it straight away.
  document.addEventListener('step2:reveal', () => reveal(false));
})();
