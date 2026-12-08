/*
 * PureLine Hygiene pricing configuration — the single source of pricing for the estimator and the server.
 *
 * Our base cost is R4.00 per pack of 10 (R0.40 per pad). The bulk tiers below are
 * PLACEHOLDERS awaiting management approval: every tier currently uses the starting price, so no
 * discount is advertised. To approve a tier, set its unitPriceCents and change approved to true.
 * The server recalculates every estimate from this file; prices sent by the browser are ignored.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PureLinePricing = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STARTING_UNIT_PRICE_CENTS = 40; // R0.40 per pad = R4.00 per pack of 10 (our base cost)

  const PRICING_TIERS = Object.freeze(
    [
      { id: 'standard', label: 'Standard supply', minQuantity: 1, maxQuantity: 9999, unitPriceCents: 40, approved: true },
      { id: 'volume', label: 'Volume supply', minQuantity: 10000, maxQuantity: 49999, unitPriceCents: 40, approved: false },
      { id: 'bulk', label: 'Bulk supply', minQuantity: 50000, maxQuantity: 199999, unitPriceCents: 40, approved: false },
      { id: 'pallet', label: 'Pallet supply', minQuantity: 200000, maxQuantity: 499999, unitPriceCents: 40, approved: false },
      { id: 'large-scale', label: 'Large-scale supply', minQuantity: 500000, maxQuantity: 1000000, unitPriceCents: 40, approved: false },
    ].map((tier) => Object.freeze(tier))
  );

  const MAX_PRICED_QUANTITY = PRICING_TIERS[PRICING_TIERS.length - 1].maxQuantity;

  // Pads are counted loose and shown as packs of 10.
  const PACK_SIZE = 10;

  // The "price you want" slider (in cents per pad, in half-cent steps = 5c per pack, up to R15.00 per pack). It starts at R0: customers choose their own price.
  // Our base cost is R4.00 per pack; a lower price is allowed but flagged for the team to review.
  const TARGET_PRICE = Object.freeze({ minCents: 0, maxCents: 150, stepCents: 0.5, defaultCents: 0 });

  /** 25 pads -> { packs: 2, loose: 5 } */
  function packsOf(quantity) {
    const q = Math.max(0, Math.floor(Number(quantity) || 0));
    return { packs: Math.floor(q / PACK_SIZE), loose: q % PACK_SIZE };
  }

  function isValidTargetPrice(cents) {
    return Number.isInteger(cents * 2) && cents >= TARGET_PRICE.minCents && cents <= TARGET_PRICE.maxCents;
  }

  /** True when the customer's price is above R0 but below our base cost of R4.00 per pack. */
  function isBelowBaseCost(cents) {
    return isValidTargetPrice(cents) && cents > 0 && cents < STARTING_UNIT_PRICE_CENTS;
  }

  /**
   * The customer's own price: price per pack of 10 and the estimated selling price
   * (quantity × chosen price per pad). hasEstimate needs both a quantity and a price above R0;
   * totalCents is still given (R0.00) while either is zero, so the page can show it.
   */
  function estimateTargetPrice(quantity, unitCents) {
    const q = Number(quantity);
    const cents = Number(unitCents);
    const packPriceCents = isValidTargetPrice(cents) ? cents * PACK_SIZE : null;
    const inRange = Number.isInteger(q) && q >= 0 && q <= MAX_PRICED_QUANTITY && packPriceCents !== null;
    return {
      hasEstimate: inRange && q > 0 && cents > 0,
      unitPriceCents: isValidTargetPrice(cents) ? cents : null,
      packPriceCents,
      totalCents: inRange ? Math.round(q * cents) : null,
    };
  }

  /** "0.35", "R0,35", "35c" style input -> 35 (cents), or null. */
  function parseRandInput(text) {
    const cleaned = String(text == null ? '' : text).replace(/[^\d.,]/g, '').replace(',', '.');
    if (!cleaned) return null;
    const value = Number(cleaned);
    if (!Number.isFinite(value)) return null;
    return Math.round(value * 100);
  }

  function getPricingTier(quantity) {
    return PRICING_TIERS.find((tier) => quantity >= tier.minQuantity && quantity <= tier.maxQuantity) || null;
  }

  /**
   * Estimated total = quantity × applicable unit price. Amounts are whole cents to avoid
   * floating-point drift. Zero or invalid quantities return no estimate rather than R0.00.
   */
  function estimateSupplyCost(quantity) {
    const q = Number(quantity);
    if (!Number.isInteger(q) || q <= 0 || q > MAX_PRICED_QUANTITY) {
      return { quantity: Number.isInteger(q) && q > 0 ? q : 0, hasEstimate: false, tier: null, unitPriceCents: null, totalCents: null };
    }
    const tier = getPricingTier(q);
    return {
      quantity: q,
      hasEstimate: true,
      tier: { id: tier.id, label: tier.label, approved: tier.approved },
      unitPriceCents: tier.unitPriceCents,
      totalCents: q * tier.unitPriceCents,
    };
  }

  /** 3000000 cents -> "R30,000.00"; 40 -> "R0.40"; 37.5 -> "R0.375" */
  function formatRand(cents) {
    const raw = Number(cents) || 0;
    if (!Number.isInteger(raw) && Number.isInteger(raw * 2)) {
      // Half a cent (R0.375 per pad): show the third decimal rather than rounding it away.
      const mills = Math.round(Math.abs(raw) * 10);
      return `${raw < 0 ? '-' : ''}R${Math.floor(mills / 1000)}.${String(mills % 1000).padStart(3, '0')}`;
    }
    const value = Math.round(raw);
    const sign = value < 0 ? '-' : '';
    const abs = Math.abs(value);
    const rands = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return `${sign}R${rands}.${String(abs % 100).padStart(2, '0')}`;
  }

  return Object.freeze({
    STARTING_UNIT_PRICE_CENTS,
    PRICING_TIERS,
    MAX_PRICED_QUANTITY,
    PACK_SIZE,
    TARGET_PRICE,
    getPricingTier,
    estimateSupplyCost,
    packsOf,
    isValidTargetPrice,
    isBelowBaseCost,
    estimateTargetPrice,
    parseRandInput,
    formatRand,
  });
});
