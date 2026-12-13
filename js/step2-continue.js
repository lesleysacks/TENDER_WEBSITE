/*
 * The form stops after Step 2. Once Step 2 is done (packs and a price chosen) two choices appear:
 * "Save and continue" straight to the contact details, or "Add packaging or delivery (optional)" first.
 */
(() => {
  'use strict';
  const step2 = document.querySelector('[data-step2]');
  const gate = document.querySelector('[data-step2-gate]');
  const open = document.querySelector('[data-step2-more-open]');
  const more = document.querySelector('[data-step2-more]');
  if (!gate || !open || !more) return;

  const sync = () => { gate.hidden = !(step2 && step2.dataset.done === 'true') && more.hidden; };
  sync();
  if (step2 && 'MutationObserver' in window) {
    new MutationObserver(sync).observe(step2, { attributes: true, attributeFilter: ['data-done'] });
  }

  function reveal(scroll) {
    more.hidden = false;
    gate.hidden = false;
    open.hidden = true;
    open.setAttribute('aria-expanded', 'true');
    if (!scroll) return;
    const target = more.querySelector('#pack-title');
    if (target) {
      target.setAttribute('tabindex', '-1');
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      target.focus({ preventScroll: true });
    }
  }

  open.addEventListener('click', () => reveal(true));
  // A restored draft that already holds packaging/delivery answers opens it straight away.
  document.addEventListener('step2:reveal', () => reveal(false));
})();
