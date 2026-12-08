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

  // ---------- Hero background ----------

  const scene = $('[data-logistics-scene]');
  if (scene) {
    const photos = (config.photography && config.photography.hero) || [];
    if (!photos.length) {
      scene.innerHTML = window.PureLineIllustrations.logisticsScene();
    } else {
      const large = (config.photography && config.photography.heroLarge) || {};
      // Slides sit on top of each other and fade. Only the first loads straight away.
      // A single photo is already in the page HTML (so the browser fetches it at once); only a carousel is built here.
      if (!(photos.length === 1 && scene.querySelector('.hero-slide'))) scene.innerHTML = photos
        .map((src, i) => `<img class="hero-slide${i === 0 ? ' is-active' : ''}" src="${src}"${large[src] ? ` srcset="${src} 2000w, ${large[src]} 3840w" sizes="100vw"` : ''} alt="${i === 0 ? 'Sanitary pad production line in a modern factory' : ''}"${i === 0 ? ' fetchpriority="high"' : ' loading="lazy" aria-hidden="true"'} decoding="async" />`)
        .join('');
      const slides = $$('.hero-slide', scene);
      const hero = scene.closest('.hero');
      let current = 0;
      let timer = null;
      const dots = [];

      const show = (index) => {
        current = (index + slides.length) % slides.length;
        slides.forEach((slide, i) => slide.classList.toggle('is-active', i === current));
        dots.forEach((dot, i) => dot.setAttribute('aria-current', String(i === current)));
      };
      const stop = () => { clearInterval(timer); timer = null; };
      const start = () => {
        stop();
        if (slides.length < 2 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        timer = setInterval(() => show(current + 1), (Number(config.heroSeconds) || 5) * 1000);
      };

      if (slides.length > 1 && hero) {
        const nav = document.createElement('div');
        nav.className = 'hero-dots';
        nav.setAttribute('role', 'group');
        nav.setAttribute('aria-label', 'Factory photos');
        slides.forEach((_, i) => {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.setAttribute('aria-label', `Show photo ${i + 1} of ${slides.length}`);
          dot.setAttribute('aria-current', String(i === 0));
          dot.addEventListener('click', () => { show(i); start(); });
          dots.push(dot);
          nav.appendChild(dot);
        });
        hero.appendChild(nav);
        // Pause while someone is pointing at or tabbing into the photos, and while the tab is hidden.
        nav.addEventListener('mouseenter', stop);
        nav.addEventListener('mouseleave', start);
        nav.addEventListener('focusin', stop);
        nav.addEventListener('focusout', start);
        document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
        start();
      }
    }
  }

  // ---------- "Inside a pad" pictures: click for a larger view ----------

  const padDialog = $('[data-pad-dialog]');
  let opener = null;
  let openedByKeyboard = false;
  if (padDialog && typeof padDialog.showModal === 'function') {
    $$('[data-pad-open]').forEach((button) => {
      button.addEventListener('click', (event) => {
        const item = button.closest('li');
        const img = $('img', item);
        $('[data-pad-dialog-img]', padDialog).src = img.currentSrc || img.src;
        $('[data-pad-dialog-img]', padDialog).alt = img.alt;
        $('[data-pad-dialog-title]', padDialog).textContent = $('.pad-cap strong', item).textContent;
        $('[data-pad-dialog-text]', padDialog).textContent = $('.pad-cap > span', item).textContent;
        padDialog.showModal();
        opener = button;
        openedByKeyboard = event.detail === 0;
      });
    });
    padDialog.addEventListener('close', () => {
      // Mouse and touch: let go of the tile so it shrinks back. Keyboard: keep focus where it was.
      if (opener && !openedByKeyboard) opener.blur();
      opener = null;
    });
    const closeDialog = () => padDialog.close();
    $('[data-pad-close]', padDialog).addEventListener('click', closeDialog);
    // Clicking the dark area outside the picture closes it too.
    padDialog.addEventListener('click', (event) => { if (event.target === padDialog) closeDialog(); });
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
