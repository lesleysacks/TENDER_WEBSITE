/*
 * The form stops after Step 2: once packs and a price are chosen, only "Save and continue" shows.
 * Packaging and delivery are optional and come on the last page, just above Submit, behind a
 * "Choose packaging or delivery" button (with a Return link that folds them away again).
 */
(() => {
  'use strict';
  const step2 = document.querySelector('[data-step2]');
  const gate = document.querySelector('[data-step2-gate]');
  if (gate) {
    const sync = () => { gate.hidden = !(step2 && step2.dataset.done === 'true'); };
    sync();
    if (step2 && 'MutationObserver' in window) {
      new MutationObserver(sync).observe(step2, { attributes: true, attributeFilter: ['data-done'] });
    }
  }

  const open = document.querySelector('[data-extras-open]');
  const close = document.querySelector('[data-extras-close]');
  const body = document.querySelector('[data-extras-body]');
  if (!open || !body) return;

  function setOpen(isOpen, focusTarget) {
    body.hidden = !isOpen;
    open.hidden = isOpen;
    open.setAttribute('aria-expanded', String(isOpen));
    if (focusTarget) focusTarget.focus({ preventScroll: false });
  }

  open.addEventListener('click', () => setOpen(true, document.getElementById('pack-title')));
  close?.addEventListener('click', () => setOpen(false, open));
  // A restored draft that already holds packaging/delivery answers opens it; a new enquiry folds it away.
  document.addEventListener('extras:reveal', () => setOpen(true));
  document.addEventListener('extras:reset', () => setOpen(false));

  // These sections now sit inside the contact form: Enter in a text box must not submit the enquiry.
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'text') event.preventDefault();
  });
})();
