'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../shared/quantity');
const P = require('../shared/pricing');
const V = require('../js/visual-tiers');

test('starting price is R0.40 per pad (R4.00 per pack)', () => {
  assert.equal(P.STARTING_UNIT_PRICE_CENTS, 40);
  assert.equal(P.formatRand(40 * P.PACK_SIZE), 'R4.00');
  assert.equal(P.TARGET_PRICE.minCents, 0, 'the price slider starts at R0');
});

test('estimated total = quantity × unit price, in rand', () => {
  const e = P.estimateSupplyCost(10000);
  assert.equal(e.unitPriceCents, 40);
  assert.equal(e.totalCents, 400000);
  assert.equal(P.formatRand(e.totalCents), 'R4,000.00');
  assert.equal(P.formatRand(P.estimateSupplyCost(1000000).totalCents), 'R400,000.00');
  assert.equal(P.formatRand(P.estimateSupplyCost(1).totalCents), 'R0.40');
  assert.equal(P.formatRand(P.estimateSupplyCost(333).totalCents), 'R133.20');
});

test('loose pads are shown as packs of 10', () => {
  assert.equal(P.PACK_SIZE, 10);
  assert.deepEqual(P.packsOf(10000), { packs: 1000, loose: 0 });
  assert.deepEqual(P.packsOf(25), { packs: 2, loose: 5 });
  assert.deepEqual(P.packsOf(0), { packs: 0, loose: 0 });
});

test('price you want: price per pack of 10 and estimated selling price', () => {
  const e = P.estimateTargetPrice(10000, 45);
  assert.equal(P.formatRand(e.packPriceCents), 'R4.50');
  assert.equal(P.formatRand(e.totalCents), 'R4,500.00');
  assert.equal(P.estimateTargetPrice(0, 45).hasEstimate, false);
  assert.equal(P.estimateTargetPrice(0, 45).packPriceCents, 450, 'pack price still shown at zero quantity');
  assert.equal(P.estimateTargetPrice(0, 0).totalCents, 0, 'R0.00 shown at 0 packs and R0');
  assert.equal(P.estimateTargetPrice(1000, 0).hasEstimate, false, 'a price of R0 is not a usable estimate');
  assert.equal(P.estimateTargetPrice(1000, 39).hasEstimate, true, 'prices below R4.00 per pack are allowed');
  assert.equal(P.isBelowBaseCost(39), true);
  assert.equal(P.isBelowBaseCost(40), false);
  assert.equal(P.isBelowBaseCost(0), false, 'R0 is not a price yet');
  assert.equal(P.TARGET_PRICE.defaultCents, 0);
});

test('typed rand prices are parsed to cents', () => {
  assert.equal(P.parseRandInput('0.35'), 35);
  assert.equal(P.parseRandInput('R0,35'), 35);
  assert.equal(P.parseRandInput('1'), 100);
  assert.equal(P.parseRandInput(''), null);
});

test('zero or invalid quantity gives no estimate instead of a misleading price', () => {
  for (const value of [0, -5, 1.5, NaN, 5000001, '']) {
    const e = P.estimateSupplyCost(value);
    assert.equal(e.hasEstimate, false, `quantity ${value}`);
    assert.equal(e.totalCents, null);
  }
});

test('pricing tiers cover 1..5,000,000 without gaps and invent no discounts', () => {
  const tiers = P.PRICING_TIERS;
  assert.equal(tiers[0].minQuantity, 1);
  assert.equal(tiers.at(-1).maxQuantity, Q.MAX_QUANTITY);
  for (let i = 1; i < tiers.length; i += 1) assert.equal(tiers[i].minQuantity, tiers[i - 1].maxQuantity + 1);
  for (const tier of tiers) {
    if (!tier.approved) assert.equal(tier.unitPriceCents, P.STARTING_UNIT_PRICE_CENTS, `${tier.id} is unapproved`);
  }
  assert.equal(P.estimateSupplyCost(9999).tier.id, 'standard');
  assert.equal(P.estimateSupplyCost(10000).tier.id, 'volume');
  assert.equal(P.estimateSupplyCost(500000).tier.id, 'large-scale');
});

test('quantity input parsing and thousands separators', () => {
  assert.equal(Q.parseQuantityInput('12,000'), 12000);
  assert.equal(Q.parseQuantityInput('12 000 pads'), 12000);
  assert.equal(Q.parseQuantityInput(''), null);
  assert.equal(Q.parseQuantityInput('abc'), null);
  assert.equal(Q.parseQuantityInput('99999999999'), Q.MAX_QUANTITY);
  assert.equal(Q.formatQuantity(1000000), '1,000,000');
  assert.equal(Q.formatQuantity(5000000), '5,000,000');
  assert.equal(Q.MAX_QUANTITY, 5000000);
  assert.equal(Q.formatQuantity(0), '0');
});

test('slider is scaled (fine at the low end) from 0 to 500,000 packs and stays in sync with typed quantities', () => {
  assert.equal(Q.sliderToQuantity(0), 0);
  assert.equal(Q.sliderToQuantity(Q.SLIDER_STEPS), 5000000);
  // The quick-jump marks (10,000 / 100,000 / 500,000 packs) sit where the curve puts them.
  assert.equal(Q.quantityToSlider(100000), 271);
  assert.equal(Q.quantityToSlider(1000000), 585);
  assert.equal(Q.quantityToSlider(5000000), 1000);
  let previous = -1;
  for (let p = 0; p <= Q.SLIDER_STEPS; p += 1) {
    const q = Q.sliderToQuantity(p);
    assert.ok(q >= previous, 'monotonic');
    previous = q;
  }
  // Typed input stays exact and the slider lands within one slider step of it.
  for (const q of [0, 500, 10000, 250000, 1000000, 2500000, 5000000]) {
    const back = Q.sliderToQuantity(Q.quantityToSlider(q));
    const oneStep = Q.sliderToQuantity(Q.quantityToSlider(q) + 1) - Q.sliderToQuantity(Q.quantityToSlider(q));
    assert.ok(Math.abs(back - q) <= Math.max(500, oneStep), `round-trip ${q} -> ${back}`);
  }
});

test('above 1,000,000 pads the +/- controls step by 10,000 packs', () => {
  assert.equal(Q.stepQuantity(1000000, 1), 1100000);
  assert.equal(Q.stepQuantity(1000000, -1), 990000);
  assert.equal(Q.stepQuantity(5000000, 1), 5000000);
});

test('+/- controls step to round numbers and respect bounds', () => {
  assert.equal(Q.stepQuantity(0, 1), 100);
  assert.equal(Q.stepQuantity(0, -1), 0);
  assert.equal(Q.stepQuantity(1000, -1), 900);
  assert.equal(Q.stepQuantity(10000, 1), 11000);
  assert.equal(Q.stepQuantity(12345, 1), 13000);
  assert.equal(Q.stepQuantity(12345, -1), 12000);
  assert.equal(Q.stepQuantity(5000000, 1), 5000000);
});

test('only pallet and large-scale supply have a picture', () => {
  assert.deepEqual(V.VISUAL_TIERS.map((t) => t.id), ['pallet', 'large-scale']);
  const expectations = [[0, null], [199999, null], [200000, 'pallet'], [499999, 'pallet'], [500000, 'large-scale'], [1000000, 'large-scale'], [5000000, 'large-scale']];
  for (const [q, id] of expectations) assert.equal(V.getVisualTier(q)?.id ?? null, id, `quantity ${q}`);
  assert.equal(V.tierProgress(0), 0);
  assert.equal(V.tierProgress(5000000), 1);
  assert.equal(V.VISUAL_TIERS[0].range, '20,000 – 49,999', 'ranges are shown in packs');
});

test('price slider runs R0 to R15.00 per pack in 5c steps, so R3.75, R7.50 and R11.25 are exact', () => {
  assert.equal(P.TARGET_PRICE.maxCents * P.PACK_SIZE, 1500);
  for (const [padCents, text] of [[37.5, 'R3.75'], [75, 'R7.50'], [112.5, 'R11.25'], [150, 'R15.00']]) {
    assert.equal(P.isValidTargetPrice(padCents), true, text);
    assert.equal(P.formatRand(padCents * P.PACK_SIZE), text);
  }
  assert.equal(P.isValidTargetPrice(150.5), false, 'above R15.00');
  assert.equal(P.isValidTargetPrice(37.25), false, 'not a 5c step');
  assert.equal(P.formatRand(37.5), 'R0.375', 'half a cent per pad is shown, not rounded away');
  const est = P.estimateTargetPrice(1001, 37.5);
  assert.equal(est.packPriceCents, 375);
  assert.equal(est.totalCents, 37538, 'total is rounded to a whole cent');
});
