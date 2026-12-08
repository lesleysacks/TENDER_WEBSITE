/*
 * Lead statuses, qualifying-question options and validation rules.
 * The browser uses these for inline feedback; the server applies the same rules authoritatively.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./pricing'));
  else root.PureLineLeadSchema = factory(root.PureLinePricing);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Pricing) {
  'use strict';

  const LEAD_STATUSES = Object.freeze(['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'CONTACTED', 'QUOTED', 'WON', 'LOST']);

  const STATUS_LABELS = Object.freeze({
    DRAFT: 'Draft',
    SUBMITTED: 'Submitted',
    UNDER_REVIEW: 'Under Review',
    CONTACTED: 'Contacted',
    QUOTED: 'Quoted',
    WON: 'Won',
    LOST: 'Lost',
  });

  const LEAD_TYPES = Object.freeze(
    [
      { value: 'tender-secured', label: 'I have secured a government tender.', registerLabel: 'Tender' },
      { value: 'tender-preparing', label: 'I am preparing a tender submission.', registerLabel: 'Preparation' },
      { value: 'organisation', label: 'I represent an NGO, charity or institution.', registerLabel: 'NGO / Institution' },
      { value: 'own-brand', label: 'I want to develop my own brand.', registerLabel: 'Own brand' },
      { value: 'procurement', label: 'I am a procurement officer.', registerLabel: 'Procurement' },
      { value: 'other', label: 'Other.', registerLabel: 'Other' },
    ].map((type) => Object.freeze(type))
  );

  const MAX_QUANTITY = 1000000;
  const LIMITS = Object.freeze({ fullName: 120, company: 160, location: 120, email: 254, phone: 30, deliveryPoint: 160, leadTypeOther: 80, packagingNotes: 1000, deliveryProximity: 120 });

  // "Choose one option" under Step 03 Packaging (customised packs). The team replies with the detail.
  const PACKAGING_OPTIONS = Object.freeze(
    [
      { value: 'stickers', label: 'Adhesive stickers on the packs (about 100mm x 100mm)', short: 'Stickers' },
      { value: 'own-bag', label: 'Packed into my own bag (brand developers)', short: 'Own bag' },
      { value: 'sleeve-12', label: '12 packs of ten combined into one sleeve', short: '12-pack sleeve' },
      { value: 'call-me', label: 'Call me to discuss alternatives', short: 'Call me' },
    ].map((option) => Object.freeze(option))
  );

  // Step 04 Delivery: the kind of load. "Nearest major centre" is a separate text answer.
  const DELIVERY_TYPES = Object.freeze(
    [
      { value: 'single', label: 'Single load to one destination' },
      { value: 'multiple', label: 'Many smaller loads to various destinations' },
    ].map((option) => Object.freeze(option))
  );

  // Trim, drop control characters and collapse internal whitespace.
  function cleanText(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function getLeadType(value) {
    return LEAD_TYPES.find((type) => type.value === value) || null;
  }

  /**
   * How a lead type is shown. For "Other", the customer's own words are added:
   * register → "Other: School governing body", label → "Other – School governing body".
   */
  function describeLeadType(requirements, form) {
    const req = requirements || {};
    const type = getLeadType(req.leadType);
    if (!type) return '';
    const other = req.leadType === 'other' ? cleanText(req.leadTypeOther) : '';
    if (form === 'register') return other ? `Other: ${other}` : type.registerLabel;
    return other ? `Other – ${other}` : type.label;
  }

  function validateRequirements(input) {
    const source = input && typeof input === 'object' ? input : {};
    const errors = {};
    const quantity = Number(source.quantity);

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      errors.quantity = 'Choose a quantity between 1 and 1,000,000 pads.';
    }
    if (!Pricing.isValidTargetPrice(source.targetUnitPriceCents) || source.targetUnitPriceCents <= 0) {
      errors.targetUnitPriceCents = `Choose the price you would like to pay: above R0.00 and up to ${Pricing.formatRand(Pricing.TARGET_PRICE.maxCents * Pricing.PACK_SIZE)} per pack.`;
    }
    if (typeof source.packaging !== 'boolean') errors.packaging = 'Packaging selection is missing.';
    if (typeof source.delivery !== 'boolean') errors.delivery = 'Delivery selection is missing.';
    if (!getLeadType(source.leadType)) errors.leadType = 'Choose the option that best describes your requirement.';
    // Optional: where the order should be delivered. Older drafts may not have it.
    if (source.deliveryPoint !== undefined && source.deliveryPoint !== null && typeof source.deliveryPoint !== 'string') {
      errors.deliveryPoint = 'Delivery point must be text.';
    }
    const deliveryPoint = cleanText(source.deliveryPoint);
    if (deliveryPoint.length > LIMITS.deliveryPoint) errors.deliveryPoint = 'Delivery point is too long.';
    // "Other" must say what the customer is; the text is kept only for "Other".
    if (source.leadTypeOther !== undefined && source.leadTypeOther !== null && typeof source.leadTypeOther !== 'string') {
      errors.leadTypeOther = 'Your description must be text.';
    }
    const leadTypeOther = source.leadType === 'other' ? cleanText(source.leadTypeOther) : '';
    if (source.leadType === 'other' && !errors.leadTypeOther) {
      if (leadTypeOther.length < 2) errors.leadTypeOther = 'Tell us what describes you under "Other".';
      else if (leadTypeOther.length > LIMITS.leadTypeOther) errors.leadTypeOther = 'Please keep your description under 80 characters.';
    }

    // Customisation and delivery answers are optional and only kept when they apply.
    const packagingOption = source.packaging === true ? cleanText(source.packagingOption) : '';
    if (packagingOption && !PACKAGING_OPTIONS.some((option) => option.value === packagingOption)) {
      errors.packagingOption = 'Choose one of the customisation options.';
    }
    const packagingNotes = source.packaging === true ? cleanText(source.packagingNotes) : '';
    if (packagingNotes.length > LIMITS.packagingNotes) errors.packagingNotes = 'Please keep your extra details under 1,000 characters.';
    const deliveryType = source.delivery === true ? cleanText(source.deliveryType) : '';
    if (deliveryType && !DELIVERY_TYPES.some((option) => option.value === deliveryType)) {
      errors.deliveryType = 'Choose one of the delivery options.';
    }
    const deliveryProximity = source.delivery === true ? cleanText(source.deliveryProximity) : '';
    if (deliveryProximity.length > LIMITS.deliveryProximity) errors.deliveryProximity = 'Please keep this under 120 characters.';

    const ok = Object.keys(errors).length === 0;
    return {
      ok,
      errors,
      value: ok
        ? {
            quantity,
            targetUnitPriceCents: source.targetUnitPriceCents,
            packaging: source.packaging,
            packagingOption,
            packagingNotes,
            delivery: source.delivery,
            deliveryPoint,
            deliveryType,
            deliveryProximity,
            leadType: source.leadType,
            leadTypeOther,
          }
        : null,
    };
  }

  const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const PHONE_PATTERN = /^\+?[\d\s()-]+$/;

  function validateContact(input) {
    const source = input && typeof input === 'object' ? input : {};
    const errors = {};
    const value = {
      fullName: cleanText(source.fullName),
      company: cleanText(source.company),
      location: cleanText(source.location),
      email: cleanText(source.email).toLowerCase(),
      phone: cleanText(source.phone),
      privacyConsent: source.privacyConsent === true,
      whatsappConsent: source.whatsappConsent === true,
    };

    if (value.fullName.length < 2) errors.fullName = 'Enter your full name.';
    else if (value.fullName.length > LIMITS.fullName) errors.fullName = 'Name is too long.';

    if (value.company.length > LIMITS.company) errors.company = 'Company name is too long.';

    if (value.location.length < 2) errors.location = 'Enter your town or city.';
    else if (value.location.length > LIMITS.location) errors.location = 'Location is too long.';

    if (!value.email) errors.email = 'Enter your email address.';
    else if (value.email.length > LIMITS.email || !EMAIL_PATTERN.test(value.email)) {
      errors.email = 'Enter a valid email address, for example name@company.co.za.';
    }

    if (value.phone) {
      const digits = value.phone.replace(/\D/g, '');
      if (value.phone.length > LIMITS.phone || !PHONE_PATTERN.test(value.phone) || digits.length < 9 || digits.length > 15) {
        errors.phone = 'Enter a valid contact number, or leave it blank.';
      }
    }

    if (!value.privacyConsent) errors.privacyConsent = 'Please confirm we may use these details to respond to your enquiry.';
    if (!value.phone) value.whatsappConsent = false;

    const ok = Object.keys(errors).length === 0;
    return { ok, errors, value: ok ? value : null };
  }

  return Object.freeze({
    LEAD_STATUSES,
    STATUS_LABELS,
    LEAD_TYPES,
    LIMITS,
    PACKAGING_OPTIONS,
    DELIVERY_TYPES,
    cleanText,
    getLeadType,
    describeLeadType,
    validateRequirements,
    validateContact,
  });
});
