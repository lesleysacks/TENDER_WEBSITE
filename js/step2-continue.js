/*
 * The form stops after Step 2: once packs and a price are chosen, only "Save and continue" shows.
 * After Save and continue, a friendly question sits between "Requirements saved" and the Continue button:
 * "Would you like packaging and delivery included in your estimate?" Yes opens both (optional) sections;
 * No thanks carries straight on to the contact details. A Return link folds the sections away again.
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

  const extras = document.querySelector('[data-extras]');
  const saved = document.querySelector('[data-stage1-success]');
  if (extras && saved) {
    // The question shows once the requirements are saved (and stays while the contact form is open).
    const showWhenSaved = () => { extras.hidden = saved.hidden; };
    showWhenSaved();
    if ('MutationObserver' in window) new MutationObserver(showWhenSaved).observe(saved, { attributes: true, attributeFilter: ['hidden'] });
  }

  const open = document.querySelector('[data-extras-open]');
  const skip = document.querySelector('[data-extras-skip]');
  const close = document.querySelector('[data-extras-close]');
  const body = document.querySelector('[data-extras-body]');
  if (!open || !body) return;

  function setOpen(isOpen, focusTarget) {
    body.hidden = !isOpen;
    open.hidden = isOpen;
    if (skip) skip.hidden = isOpen;
    open.setAttribute('aria-expanded', String(isOpen));
    if (focusTarget) focusTarget.focus({ preventScroll: false });
  }

  open.addEventListener('click', () => setOpen(true, document.getElementById('pack-title')));
  close?.addEventListener('click', () => setOpen(false, open));
  skip?.addEventListener('click', () => {
    setOpen(false);
    document.querySelector('[data-continue-details]')?.click();
  });
  // A restored draft that already holds packaging/delivery answers opens it; a new enquiry folds it away.
  document.addEventListener('extras:reveal', () => setOpen(true));
  document.addEventListener('extras:reset', () => setOpen(false));

  // Enter in a text box here must not submit or jump anywhere.
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'text') event.preventDefault();
  });
})();
