/*
 * Supply-volume visual tiers. These describe illustrations only — they are not packaging
 * specifications. Pricing tiers live separately in shared/pricing.js.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PureLineVisualTiers = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const VISUAL_TIERS = Object.freeze(
    [
      // Quantities are pads; the ranges are shown in packs of 10.
      { id: 'pallet', min: 200000, max: 499999, label: 'Pallet quantities', range: '20,000 – 49,999' },
      { id: 'large-scale', min: 500000, max: 1000000, label: 'Large-scale supply', range: '50,000 – 100,000' },
    ].map((tier) => Object.freeze(tier))
  );

  /** The picture for this quantity, or null below pallet size (no picture is shown then). */
  function getVisualTier(quantity) {
    const q = Math.max(0, Math.min(1000000, Math.round(Number(quantity) || 0)));
    return VISUAL_TIERS.find((tier) => q >= tier.min && q <= tier.max) || null;
  }

  /** 0..1 position inside the tier, used for gentle CSS scaling as quantity grows. */
  function tierProgress(quantity) {
    const tier = getVisualTier(quantity);
    if (!tier) return 0;
    const q = Math.max(tier.min, Math.min(tier.max, Number(quantity) || 0));
    return (q - tier.min) / (tier.max - tier.min);
  }

  return Object.freeze({ VISUAL_TIERS, getVisualTier, tierProgress });
});
