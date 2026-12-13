/*
 * Quantity estimator, supply visualiser and cost estimator. One quantity state drives the slider,
 * the typed input, the +/- controls, the visualiser and the cost estimator.
 * Exposes window.PureLineEstimator for the lead funnel.
 */
(function () {
  'use strict';

  const Q = window.PureLineQuantity;
  const P = window.PureLinePricing;
  const V = window.PureLineVisualTiers;
  const art = window.PureLineIllustrations;
  const config = window.PURELINE_CONFIG || {};
  const photos = config.photography || {};

  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  const els = {
    range: $('[data-qty-range]'),
    input: $('[data-qty-input]'),
    packInput: $('[data-pack-input]'),
    step2: $('[data-step2]'),
    steps: $$('[data-qty-step]'),
    product: $('[data-visual-product]'),
    tierStage: $('[data-visual-tier]'),
    tierLabel: $('[data-visual-tier-label]'),
    tierRange: $('[data-visual-tier-range]'),
    supply: $('[data-visual-supply]'),
    supplyFoot: $('[data-visual-foot]'),
    priceNote: $('[data-price-note]'),
    qtyLoose: $('[data-qty-loose]'),
    qtyLimit: $('[data-qty-limit]'),
    priceInput: $('[data-price-input]'),
    priceRange: $('[data-price-range]'),
    priceSteps: $$('[data-price-step]'),
    packPriceInput: $('[data-pack-price-input]'),
    costPacks: $('[data-cost-packs]'),
    costBase: $('[data-cost-base]'),
    costPackPrice: $('[data-cost-pack-price]'),
    costTotal: $('[data-cost-total]'),
    packaging: $('[data-req="packaging"]'),
    collect: $('[data-req="collect"]'),
    deliveryPoint: $('[data-req="deliveryPoint"]'),
    packagingNote: $('[data-packaging-note]'),
    packagingPanel: $('[data-packaging-panel]'),
    packagingOptions: $$('[data-req="packagingOption"]'),
    packagingNotes: $('[data-req="packagingNotes"]'),
    deliveryPanel: $('[data-delivery-panel]'),
    deliveryTypes: $$('[data-req="deliveryType"]'),
    deliveryProximity: $('[data-req="deliveryProximity"]'),
    deliveryHint: $('[data-delivery-hint]'),
  };

  if (!els.range || !els.input) return;

  const PRICE = P.TARGET_PRICE;
  // delivery: true unless the customer ticks "I will arrange collection".
  const state = { quantity: 0, targetCents: PRICE.defaultCents, packaging: false, packagingOption: '', packagingNotes: '', delivery: true, deliveryPoint: '', deliveryType: '', deliveryProximity: '' };

  const centsText = (cents) => (cents / 100).toFixed(Number.isInteger(cents) ? 2 : 3); // 30 -> "0.30", 37.5 -> "0.375" (input shows the R prefix)
  const packsText = (quantity) => {
    const { packs, loose } = P.packsOf(quantity);
    return { packs: Q.formatQuantity(packs), loose };
  };
  const listeners = new Set();
  let currentTierId = null;

  const tierImage = (tier) => {
    const src = photos.tiers && photos.tiers[tier.id];
    return src
      ? `<img src="${src}" alt="${tier.label} of PureLine Hygiene sanitary pads (supply volume)" loading="lazy" decoding="async" />`
      : art.tierIllustration(tier.id, `Illustration: ${tier.label.toLowerCase()}`);
  };

  // ---------- Rendering ----------

  function renderQuantityControls(source) {
    if (els.qtyLimit && source !== 'input' && source !== 'packs' && source !== 'limit') els.qtyLimit.hidden = true;
    const formatted = Q.formatQuantity(state.quantity);
    if (source !== 'range') els.range.value = String(Q.quantityToSlider(state.quantity));
    els.range.setAttribute('aria-valuetext', `${packsText(state.quantity).packs} packs (${formatted} pads)`);
    if (source !== 'input') els.input.value = formatted;
    els.steps.forEach((button) => {
      const direction = Number(button.dataset.qtyStep);
      button.disabled = direction < 0 ? state.quantity <= Q.MIN_QUANTITY : state.quantity >= Q.MAX_QUANTITY;
    });
    const { packs, loose } = packsText(state.quantity);
    if (source !== 'packs') els.packInput.value = packs;
    els.qtyLoose.textContent = loose ? `${packs} packs + ${loose} single pad${loose === 1 ? '' : 's'}.` : '';
  }

  function renderPriceControls(source) {
    $$('[data-price-mark]').forEach((mark) => mark.classList.toggle('is-active', Number(mark.dataset.priceMark) === state.targetCents));
    if (source !== 'range') els.priceRange.value = String(state.targetCents);
    els.priceRange.setAttribute('aria-valuetext', `${P.formatRand(state.targetCents * P.PACK_SIZE)} per pack of 10`);
    if (source !== 'input') els.priceInput.value = centsText(state.targetCents);
    if (source !== 'pack') els.packPriceInput.value = centsText(state.targetCents * P.PACK_SIZE);
    els.priceSteps.forEach((button) => {
      const direction = Number(button.dataset.priceStep);
      button.disabled = direction < 0 ? state.targetCents <= PRICE.minCents : state.targetCents >= PRICE.maxCents;
    });
  }

  function renderVisualiser() {
    // Below pallet size the supply panel stays as a faded placeholder (pallet picture).
    const real = V.getVisualTier(state.quantity);
    const tier = real || V.VISUAL_TIERS[0];
    $$('[data-qty-mark]').forEach((mark) => mark.classList.toggle('is-active', Number(mark.dataset.qtyMark) * P.PACK_SIZE === state.quantity));
    els.supply.hidden = false;
    els.supplyFoot.hidden = false;
    els.supply.classList.toggle('is-placeholder', !real);
    els.tierStage.style.setProperty('--tier-progress', real ? V.tierProgress(state.quantity).toFixed(3) : '1');
    const key = real ? tier.id : 'placeholder';
    if (key !== currentTierId) {
      currentTierId = key;
      els.tierStage.dataset.tier = tier.id;
      els.tierStage.innerHTML = tierImage(tier);
      els.tierStage.classList.remove('is-entering');
      void els.tierStage.offsetWidth; // restart the entrance transition
      els.tierStage.classList.add('is-entering');
      els.tierLabel.textContent = real ? tier.label : 'Pallet quantities start from 20,000 packs';
      els.tierRange.textContent = real ? `${tier.range} packs` : '';
    }
  }

  function renderCost() {
    const wanted = P.estimateTargetPrice(state.quantity, state.targetCents);
    const { packs, loose } = packsText(state.quantity);
    const packsLabel = `${packs} pack${packs === '1' ? '' : 's'}${loose ? ` + ${loose} single pad${loose === 1 ? '' : 's'}` : ''}`;

    // "You asked for 4,050 packs at your required price of R3.50 per pack. This comes to R14,175.00"
    els.costPacks.textContent = packsLabel;
    els.costPackPrice.textContent = P.formatRand(state.targetCents * P.PACK_SIZE);
    // Step 2 is complete once there are packs and a price above R0 (the same rule as saving).
    if (els.step2) els.step2.dataset.done = String(Boolean(wanted.hasEstimate));
    els.costTotal.textContent = P.formatRand(wanted.totalCents || 0);
    els.costBase.textContent = wanted.hasEstimate ? `${Q.formatQuantity(state.quantity)} pads in total.` : '';
    if (els.priceNote) els.priceNote.hidden = !P.isBelowBaseCost(state.targetCents);
  }

  function setTargetPrice(cents, source) {
    const next = Math.min(PRICE.maxCents, Math.max(PRICE.minCents, Math.round((Number(cents) || PRICE.defaultCents) * 2) / 2));
    const changed = next !== state.targetCents;
    state.targetCents = next;
    renderPriceControls(source);
    renderCost();
    if (changed) emit();
  }

  function emit() {
    const snapshot = api.getRequirements();
    listeners.forEach((listener) => listener(snapshot));
  }

  function setQuantity(value, source) {
    const next = Q.normaliseQuantity(value);
    const changed = next !== state.quantity;
    state.quantity = next;
    renderQuantityControls(source);
    renderVisualiser();
    renderCost();
    if (changed) emit();
  }

  // ---------- Events ----------

  $$('[data-qty-mark]').forEach((mark) => {
    mark.addEventListener('click', () => setQuantity(Number(mark.dataset.qtyMark) * P.PACK_SIZE, 'mark'));
  });

  els.range.addEventListener('input', () => setQuantity(Q.sliderToQuantity(els.range.value), 'range'));

  // Thousands separators appear as the visitor types (12000 -> 12,000) and the cursor stays where it was.
  function groupAsTyped(input) {
    const raw = input.value;
    const caret = input.selectionStart == null ? raw.length : input.selectionStart;
    const digitsBefore = raw.slice(0, caret).replace(/\D/g, '').length;
    const digits = raw.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    if (grouped === raw) return;
    input.value = grouped;
    let seen = 0, pos = 0;
    while (pos < grouped.length && seen < digitsBefore) { if (/\d/.test(grouped[pos])) seen += 1; pos += 1; }
    try { input.setSelectionRange(pos, pos); } catch (e) { /* not every input type allows it */ }
  }
  // Tell the visitor when a typed number is above the most the estimator takes (instead of silently changing it).
  function showLimit(digitsText, perUnit) {
    const typed = Number(String(digitsText).replace(/\D/g, '').slice(0, 12) || 0) * perUnit;
    const over = typed > Q.MAX_QUANTITY;
    if (els.qtyLimit) els.qtyLimit.hidden = !over;
    return over;
  }
  // Page Up / Page Down move ten steps at a time in the number boxes.
  function bigStep(event) {
    if (event.key !== 'PageUp' && event.key !== 'PageDown') return;
    event.preventDefault();
    const direction = event.key === 'PageUp' ? 1 : -1;
    let next = state.quantity;
    for (let i = 0; i < 10; i += 1) next = Q.stepQuantity(next, direction);
    setQuantity(next);
  }
  [els.input, els.packInput, els.range].forEach((el) => el && el.addEventListener('keydown', bigStep));

  els.input.addEventListener('input', () => {
    groupAsTyped(els.input);
    const over = showLimit(els.input.value, 1);
    const parsed = Q.parseQuantityInput(els.input.value);
    setQuantity(parsed === null ? 0 : parsed, over ? 'limit' : 'input');
  });
  els.input.addEventListener('blur', () => {
    els.input.value = Q.formatQuantity(state.quantity);
  });

  // Packs of 10: typing packs sets the pad quantity to packs × 10.
  els.packInput.addEventListener('input', () => {
    groupAsTyped(els.packInput);
    const over = showLimit(els.packInput.value, P.PACK_SIZE);
    const packs = Q.parseQuantityInput(els.packInput.value);
    setQuantity(packs === null ? 0 : packs * P.PACK_SIZE, over ? 'limit' : 'packs');
  });
  els.packInput.addEventListener('blur', () => {
    els.packInput.value = packsText(state.quantity).packs;
  });
  els.packInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      setQuantity(Q.stepQuantity(state.quantity, event.key === 'ArrowUp' ? 1 : -1));
    }
  });
  els.input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      setQuantity(Q.stepQuantity(state.quantity, event.key === 'ArrowUp' ? 1 : -1));
    }
  });

  els.steps.forEach((button) =>
    button.addEventListener('click', () => setQuantity(Q.stepQuantity(state.quantity, Number(button.dataset.qtyStep))))
  );

  $$('[data-price-mark]').forEach((mark) => {
    mark.addEventListener('click', () => setTargetPrice(Number(mark.dataset.priceMark), 'mark'));
  });

  els.priceRange.addEventListener('input', () => setTargetPrice(Number(els.priceRange.value), 'range'));
  els.priceInput.addEventListener('input', () => {
    const cents = P.parseRandInput(els.priceInput.value);
    if (cents !== null && P.isValidTargetPrice(cents)) setTargetPrice(cents, 'input');
  });
  els.priceInput.addEventListener('blur', () => {
    const cents = P.parseRandInput(els.priceInput.value);
    setTargetPrice(cents === null ? state.targetCents : cents);
  });
  els.priceInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      setTargetPrice(state.targetCents + (event.key === 'ArrowUp' ? PRICE.stepCents : -PRICE.stepCents));
    }
  });
  // Price per pack of 10: R3.50 per pack -> R0.35 per pad (rounded to the nearest half cent per pad).
  const packCentsToPad = (cents) => Math.round(cents / (P.PACK_SIZE / 2)) / 2; // nearest 5c per pack
  els.packPriceInput.addEventListener('input', () => {
    const cents = P.parseRandInput(els.packPriceInput.value);
    if (cents !== null && P.isValidTargetPrice(packCentsToPad(cents))) setTargetPrice(packCentsToPad(cents), 'pack');
  });
  els.packPriceInput.addEventListener('blur', () => {
    const cents = P.parseRandInput(els.packPriceInput.value);
    setTargetPrice(cents === null ? state.targetCents : packCentsToPad(cents));
  });
  els.packPriceInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      setTargetPrice(state.targetCents + (event.key === 'ArrowUp' ? PRICE.stepCents : -PRICE.stepCents));
    }
  });
  els.priceSteps.forEach((button) =>
    button.addEventListener('click', () => setTargetPrice(state.targetCents + Number(button.dataset.priceStep) * PRICE.stepCents))
  );

  function renderDelivery() {
    els.deliveryPoint.disabled = !state.delivery;
    els.deliveryPoint.closest('.field').classList.toggle('is-disabled', !state.delivery);
    // Packaging and delivery are additional costs, quoted separately from the Base-Cost-Quotation.
    if (els.packagingNote) els.packagingNote.hidden = !state.packaging;
    // The questions open when customising is ticked, and the delivery questions once a delivery point is typed.
    if (els.packagingPanel) els.packagingPanel.hidden = !state.packaging;
    if (els.deliveryPanel) els.deliveryPanel.hidden = !(state.delivery && state.deliveryPoint.trim());
    if (els.deliveryHint) {
      if (!els.deliveryHint.dataset.html) els.deliveryHint.dataset.html = els.deliveryHint.innerHTML;
      if (state.delivery) els.deliveryHint.innerHTML = els.deliveryHint.dataset.html;
      else els.deliveryHint.textContent = els.deliveryHint.dataset.textCollect;
    }
  }

  [els.packaging, els.collect].forEach((checkbox) =>
    checkbox.addEventListener('change', () => {
      state.packaging = els.packaging.checked;
      state.delivery = !els.collect.checked;
      renderDelivery();
      emit();
    })
  );
  els.deliveryPoint.addEventListener('input', () => {
    state.deliveryPoint = els.deliveryPoint.value;
    renderDelivery();
    emit();
  });
  els.packagingOptions.forEach((radio) =>
    radio.addEventListener('change', () => {
      state.packagingOption = radio.checked ? radio.value : state.packagingOption;
      emit();
    })
  );
  els.packagingNotes.addEventListener('input', () => {
    state.packagingNotes = els.packagingNotes.value;
    emit();
  });
  els.deliveryTypes.forEach((radio) =>
    radio.addEventListener('change', () => {
      state.deliveryType = radio.checked ? radio.value : state.deliveryType;
      emit();
    })
  );
  els.deliveryProximity.addEventListener('input', () => {
    state.deliveryProximity = els.deliveryProximity.value;
    emit();
  });

  // ---------- Public API ----------

  const api = Object.freeze({
    getRequirements: () => ({
      quantity: state.quantity,
      targetUnitPriceCents: state.targetCents,
      packaging: state.packaging,
      packagingOption: state.packaging ? state.packagingOption : '',
      packagingNotes: state.packaging ? state.packagingNotes.replace(/\s+/g, ' ').trim() : '',
      delivery: state.delivery,
      deliveryPoint: state.deliveryPoint.replace(/\s+/g, ' ').trim(),
      deliveryType: state.delivery ? state.deliveryType : '',
      deliveryProximity: state.delivery ? state.deliveryProximity.replace(/\s+/g, ' ').trim() : '',
    }),
    setRequirements(requirements) {
      state.packaging = Boolean(requirements.packaging);
      state.delivery = Boolean(requirements.delivery);
      state.deliveryPoint = typeof requirements.deliveryPoint === 'string' ? requirements.deliveryPoint : '';
      state.packagingOption = requirements.packagingOption || '';
      state.packagingNotes = requirements.packagingNotes || '';
      state.deliveryType = requirements.deliveryType || '';
      state.deliveryProximity = requirements.deliveryProximity || '';
      els.packagingOptions.forEach((radio) => { radio.checked = radio.value === state.packagingOption; });
      els.packagingNotes.value = state.packagingNotes;
      els.deliveryTypes.forEach((radio) => { radio.checked = radio.value === state.deliveryType; });
      els.deliveryProximity.value = state.deliveryProximity;
      els.packaging.checked = state.packaging;
      els.collect.checked = !state.delivery;
      els.deliveryPoint.value = state.deliveryPoint;
      renderDelivery();
      if (P.isValidTargetPrice(requirements.targetUnitPriceCents)) state.targetCents = requirements.targetUnitPriceCents;
      renderPriceControls();
      setQuantity(requirements.quantity);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    focusQuantity() {
      els.packInput.focus();
    },
  });
  window.PureLineEstimator = api;

  // ---------- Initial render ----------

  els.product.innerHTML = photos.product
    ? `<img src="${photos.product}" alt="PureLine Hygiene sanitary pads, individually wrapped, sold in packs of 10" loading="lazy" decoding="async" />`
    : art.productIllustration();
  els.packaging.checked = state.packaging;
  els.collect.checked = !state.delivery;
  els.deliveryPoint.value = state.deliveryPoint;
  renderDelivery();
  Object.assign(els.priceRange, { min: PRICE.minCents, max: PRICE.maxCents, step: PRICE.stepCents });
  // The slider moves in 1c per pad = 10c per pack; its scale is shown per pack.
  renderPriceControls();
  setQuantity(state.quantity);
})();
