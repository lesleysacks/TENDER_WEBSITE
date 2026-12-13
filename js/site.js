/*
 * Shared page behaviour: mobile navigation and the hero background image.
 */
(function () {
  'use strict';

  const config = window.PURELINE_CONFIG || {};
  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  // ---------- Mobile navigation ----------

  const header = $('.site-header');
  const toggle = $('.menu-toggle');
  const nav = $('.main-nav');

  const setMenuOpen = (open) => {
    if (!header || !toggle) return;
    header.classList.toggle('menu-open', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  };

  toggle?.addEventListener('click', () => setMenuOpen(toggle.getAttribute('aria-expanded') !== 'true'));
  nav?.querySelectorAll('a').forEach((link) => link.addEventListener('click', () => setMenuOpen(false)));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && toggle?.getAttribute('aria-expanded') === 'true') {
      setMenuOpen(false);
      toggle.focus();
    }
  });

  // ---------- Business email (from site-config.js) ----------
  // Links read "PureLine Hygiene"; only the mailto target carries the address.

  if (config.businessEmail) {
    document.querySelectorAll('[data-business-email]').forEach((link) => {
      // Keep any pre-filled subject/body (?subject=…&body=…) when swapping in the address.
      const query = (link.getAttribute('href') || '').split('?')[1];
      link.href = `mailto:${config.businessEmail}${query ? `?${query}` : ''}`;
    });
  }

  // ---------- "You are here": the step being worked on glows ----------

  const stepCards = $$('#lead-type, .est-step');
  if (stepCards.length) {
    const inStep = (node) => (node && node.closest ? node.closest('#lead-type, .est-step') : null);
    const setActive = (card) => stepCards.forEach((c) => c.classList.toggle('is-current', c === card));
    stepCards.forEach((card) => {
      card.addEventListener('focusin', () => setActive(card));
      card.addEventListener('pointerdown', () => setActive(card));
    });
    // Clicking or tabbing away from every step stops the glow.
    document.addEventListener('pointerdown', (event) => { if (!inStep(event.target)) setActive(null); });
    document.addEventListener('focusin', (event) => { if (!inStep(event.target)) setActive(null); });
  }
})();
