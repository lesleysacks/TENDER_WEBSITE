/*
 * Two tap-to-answer questions on the landing screen ("who are you" and "roughly how many packs").
 * They do not keep their own answers: a tap ticks the real Step 1 box or fills the real packs-of-10 box,
 * so the progress bar, the saved draft and the enquiry all behave exactly as if the visitor had used Step 1 / Step 2.
 */
(function () {
  'use strict';
  const root = document.querySelector('[data-hero-quick]');
  if (!root) return;

  const radios = Array.from(document.querySelectorAll('input[name="leadType"]'));
  const packInput = document.querySelector('[data-pack-input]');
  const whoChips = Array.from(root.querySelectorAll('[data-who]'));
  const qtyChips = Array.from(root.querySelectorAll('[data-packs]'));
  if (!radios.length || !packInput) return;

  let unsure = false;
  const reduce = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const packsNow = () => Number(String(packInput.value).replace(/[^\d]/g, '')) || 0;

  function paint() {
    const checked = radios.find((r) => r.checked);
    whoChips.forEach((chip) => chip.setAttribute('aria-pressed', String(!!checked && chip.dataset.who === checked.value)));
    const packs = packsNow();
    qtyChips.forEach((chip) => {
      const on = chip.dataset.packs === 'unsure' ? unsure && packs === 0 : packs > 0 && Number(chip.dataset.packs) === packs;
      chip.setAttribute('aria-pressed', String(on));
    });
  }

  function maybeContinue() {
    const answeredWho = radios.some((r) => r.checked);
    if (!answeredWho || !(packsNow() > 0 || unsure)) return;
    const target = document.getElementById('quantity-step') || document.getElementById('calculator');
    if (target) target.scrollIntoView({ behavior: reduce() ? 'auto' : 'smooth', block: 'start' });
  }

  whoChips.forEach((chip) =>
    chip.addEventListener('click', () => {
      const radio = radios.find((r) => r.value === chip.dataset.who);
      if (!radio) return;
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
      paint();
      maybeContinue();
    })
  );

  qtyChips.forEach((chip) =>
    chip.addEventListener('click', () => {
      if (chip.dataset.packs === 'unsure') {
        unsure = true;
      } else {
        unsure = false;
        packInput.value = chip.dataset.packs;
        packInput.dispatchEvent(new Event('input', { bubbles: true }));
        packInput.dispatchEvent(new Event('blur'));
      }
      paint();
      maybeContinue();
    })
  );

  // Stay in step when the visitor uses Step 1 / Step 2 directly, or a saved draft is restored.
  radios.forEach((r) => r.addEventListener('change', paint));
  packInput.addEventListener('input', () => { unsure = false; paint(); });
  window.addEventListener('pageshow', paint);
  paint();
  setTimeout(paint, 400);
})();
