/*
 * Two-stage lead capture.
 *   Stage 1 (50%): requirements + qualifying answer are saved on the server as a DRAFT.
 *   Stage 2 (100%): contact details are attached and the enquiry is SUBMITTED.
 * Progress only reaches 100% after the server accepts the submission.
 */
(function () {
  'use strict';

  const estimator = window.PureLineEstimator;
  const P = window.PureLinePricing;
  const Q = window.PureLineQuantity;
  const S = window.PureLineLeadSchema;
  const config = window.PURELINE_CONFIG || {};
  const API = config.apiBase || '/api';
  // When set, enquiries go straight to the Google Apps Script web app instead of the Node server.
  const APPS_SCRIPT = config.leadsEndpoint || '';
  const SESSION_KEY = 'pureline-enquiry';

  const $ = (selector, scope = document) => scope.querySelector(selector);
  const $$ = (selector, scope = document) => Array.from(scope.querySelectorAll(selector));

  const els = {
    progress: $('[data-progress]'),
    progressBar: $('[data-progress-bar]'),
    progressText: $('[data-progress-text]'),
    progressSteps: $$('[data-progress-step]'),
    stage1: $('[data-stage1]'),
    leadTypes: $$('input[name="leadType"]'),
    leadTypeOther: $('[data-lead-type-other]'),
    stage1Error: $('[data-stage1-error]'),
    stage1Success: $('[data-stage1-success]'),
    turnstileBox: $('[data-turnstile]'),
    saveDraft: $('[data-save-draft]'),
    stage2: $('[data-stage2]'),
    continueBar: $('[data-continue-bar]'),
    continueBtn: $('[data-continue-details]'),
    stage2Heading: $('[data-stage2] h3'),
    summary: (key) => $(`[data-summary="${key}"]`),
    syncStatus: $('[data-sync-status]'),
    editRequirements: $('[data-edit-requirements]'),
    form: $('[data-contact-form]'),
    formStatus: $('[data-form-status]'),
    submit: $('[data-submit-enquiry]'),
    confirmation: $('[data-confirmation]'),
    confirmationReference: $('[data-confirmation-reference]'),
    whatsapp: $('[data-whatsapp-link]'),
    newEnquiry: $('[data-new-enquiry]'),
    artwork: $('[data-artwork]'),
    artworkInput: $('[data-artwork-input]'),
    artworkList: $('[data-artwork-list]'),
    confirmationArtwork: $('[data-confirmation-artwork]'),
  };

  if (!estimator || !els.stage1) return;

  let session = readSession(); // { reference, token }
  let stage = 'start'; // 'start' | 'draft' | 'submitted'
  let syncTimer = null;
  let syncPromise = null;
  let pendingSync = false;
  let draftIdempotencyKey = null;

  // Cloudflare Turnstile (optional bot check). Only loaded when the server reports a site key.
  const turnstile = { enabled: false, widget: null, token: '' };

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = resolve;
      script.onerror = () => reject(new Error(`Could not load ${src}`));
      document.head.append(script);
    });
  }

  async function initTurnstile() {
    try {
      const { turnstileSiteKey } = await api('GET', '/config');
      if (!turnstileSiteKey) return;
      turnstile.enabled = true;
      await loadScript('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
      els.turnstileBox.hidden = false;
      turnstile.widget = window.turnstile.render(els.turnstileBox, {
        sitekey: turnstileSiteKey,
        callback: (token) => { turnstile.token = token; },
        'expired-callback': () => { turnstile.token = ''; },
        'error-callback': () => { turnstile.token = ''; },
      });
    } catch {
      /* If the check cannot load, the server still refuses unverified submissions. */
    }
  }

  function resetTurnstile() {
    if (!turnstile.enabled) return;
    turnstile.token = '';
    try { window.turnstile?.reset(turnstile.widget); } catch { /* widget not ready */ }
  }

  // ---------- Session storage (per tab; failures are harmless) ----------

  function readSession() {
    try {
      const value = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null');
      return value && value.reference && value.token ? value : null;
    } catch {
      return null;
    }
  }
  function writeSession(value) {
    session = value;
    try {
      if (value) sessionStorage.setItem(SESSION_KEY, JSON.stringify(value));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* storage unavailable: the draft still lives for this page view */
    }
  }

  const randomKey = () =>
    window.crypto && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  // ---------- API ----------

  /**
   * Google Apps Script cannot answer CORS preflight requests or read custom headers, so every call
   * is a "simple" text/plain POST carrying an action, the reference and the edit token. Apps Script
   * always replies HTTP 200; the real status is in the JSON body.
   */
  function appsScriptRequest(method, path, body) {
    const [, reference, submit] = path.match(/^\/leads\/([^/]+)(\/submit|\/artwork)?$/) || [];
    let action;
    if (path === '/config') action = 'config';
    else if (path === '/leads' && method === 'POST') action = 'create';
    else if (submit === '/submit') action = 'submit';
    else if (submit === '/artwork') action = 'upload';
    else if (method === 'PATCH') action = 'update';
    else action = 'get';
    const payload = { action, ...(body || {}) };
    // The backend rejects drafts saved within 3 seconds of the page opening (a bot signal).
    if (action === 'create') payload.elapsedMs = Math.round(performance.now());
    if (reference) payload.ref = reference;
    if (session && reference) payload.token = session.token;
    return fetch(APPS_SCRIPT, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
    }).then(async (response) => {
      const data = await response.json().catch(() => ({}));
      const status = response.ok && data && typeof data.status === 'number' ? data.status : response.ok ? 200 : response.status;
      return { ok: status < 400, status, data };
    });
  }

  /** Real people never hit the backend's "too fast" checks; this pause makes sure of it. */
  const MIN_MS = 3200;
  const waitUntil = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  let draftCreatedAt = 0;

  async function api(method, path, body) {
    if (APPS_SCRIPT) {
      if (method === 'POST' && path === '/leads') await waitUntil(MIN_MS - performance.now());
      if (/\/submit$/.test(path) && draftCreatedAt) await waitUntil(draftCreatedAt + MIN_MS - Date.now());
      let result;
      try {
        result = await appsScriptRequest(method, path, body);
      } catch (error) {
        // Usually the web app is not deployed with "Who has access: Anyone", so Google answers with a
        // sign-in page instead of JSON and the browser blocks it.
        console.warn(`[enquiry] Could not reach the Apps Script web app (${APPS_SCRIPT}). Open that URL in a private window: it should show {"ok":true}. If it asks you to sign in, redeploy with "Who has access: Anyone".`, error);
        throw Object.assign(new Error('We could not reach our server. Your selections are still here — please try again.'), { code: 'network' });
      }
      if (!result.ok) {
        const data = result.data || {};
        throw Object.assign(new Error(data.message || 'Something went wrong. Please try again.'), {
          code: data.error || 'http',
          status: result.status,
          errors: data.errors || {},
        });
      }
      return result.data;
    }

    let response;
    try {
      response = await fetch(`${API}${path}`, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(session ? { 'X-Lead-Token': session.token } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
      });
    } catch {
      throw Object.assign(new Error('We could not reach our server. Your selections are still here — please try again.'), { code: 'network' });
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok && !data.error) {
      // Not our API (e.g. a static file server that cannot save enquiries).
      console.warn(`[enquiry] ${method} ${API}${path} returned HTTP ${response.status} without an API response. Is the site running with "npm start"?`);
      throw Object.assign(new Error('We could not save your enquiry right now. Please try again in a moment.'), {
        code: 'unavailable',
        status: response.status,
        errors: {},
      });
    }
    if (!response.ok) {
      throw Object.assign(new Error(data.message || 'Something went wrong. Please try again.'), {
        code: data.error || 'http',
        status: response.status,
        errors: data.errors || {},
      });
    }
    return data;
  }

  // ---------- Artwork uploads (logo or artwork for customised packs) ----------
  // Files are chosen in Step 03. A file cannot go to Drive until the draft exists, so before
  // "Save and continue" it waits in the browser (state 'queued') and is sent right after saving.

  const ART = { maxBytes: 10 * 1024 * 1024, maxFiles: 5, maxTotal: 25 * 1024 * 1024, types: /\.(pdf|png|jpe?g|svg|eps|ai)$/i };
  let artworkFiles = []; // [{ name, size, state: 'queued' | 'uploading' | 'saved' | 'error', message, file }]
  const emailFallback = 'Please email it to us instead, quoting your reference.';

  const formatSize = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

  function renderArtwork() {
    if (!els.artwork) return;
    // Only with the Apps Script backend, and while "customize my packs" is ticked.
    els.artwork.hidden = !(Boolean(APPS_SCRIPT) && stage !== 'submitted' && Boolean(currentRequirements().packaging));
    els.artworkList.innerHTML = '';
    for (const file of artworkFiles) {
      const li = document.createElement('li');
      li.className = `artwork-item is-${file.state}`;
      const mark = file.state === 'saved' ? '✓' : file.state === 'error' ? '!' : '…';
      const detail = { saved: 'Saved', uploading: 'Uploading…', queued: 'Ready: sent when you save and continue' }[file.state] || file.message;
      li.textContent = `${mark} ${file.name} (${formatSize(file.size)}): ${detail}`;
      els.artworkList.appendChild(li);
    }
  }

  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = () => reject(new Error('We could not read that file.'));
      reader.readAsDataURL(file);
    });
  }

  async function sendArtwork(entry) {
    entry.state = 'uploading';
    renderArtwork();
    try {
      await syncPromise;
      const data = await readBase64(entry.file);
      await api('POST', `/leads/${session.reference}/artwork`, { fileName: entry.name, data });
      entry.state = 'saved';
      entry.file = null;
    } catch (error) {
      entry.state = 'error';
      entry.message = error.message || `The upload failed. ${emailFallback}`;
    }
    renderArtwork();
  }

  async function addArtworkFile(file) {
    const entry = { name: file.name, size: file.size, state: stage === 'draft' ? 'uploading' : 'queued', message: '', file };
    const kept = artworkFiles.filter((f) => f.state !== 'error');
    if (!ART.types.test(file.name)) entry.message = 'Not a supported type. Use PDF, PNG, JPG, SVG, EPS or AI.';
    else if (file.size === 0) entry.message = 'That file is empty.';
    else if (file.size > ART.maxBytes) entry.message = `Over 10 MB. Please send a smaller version, or ${emailFallback.toLowerCase()}`;
    else if (kept.length >= ART.maxFiles) entry.message = `Up to ${ART.maxFiles} files. ${emailFallback}`;
    else if (kept.reduce((sum, f) => sum + f.size, 0) + file.size > ART.maxTotal) entry.message = `Over 25 MB in total. ${emailFallback}`;
    if (entry.message) {
      entry.state = 'error';
      entry.file = null;
      artworkFiles.push(entry);
      renderArtwork();
      return;
    }
    artworkFiles.push(entry);
    if (stage === 'draft') await sendArtwork(entry);
    else renderArtwork();
  }

  /** Right after the draft is saved: send the files that were waiting (only if customising is still ticked). */
  async function flushArtwork() {
    if (!currentRequirements().packaging) {
      artworkFiles = artworkFiles.filter((f) => f.state !== 'queued');
      renderArtwork();
      return;
    }
    for (const entry of artworkFiles.filter((f) => f.state === 'queued')) await sendArtwork(entry);
  }

  async function onArtworkPicked() {
    const files = Array.from(els.artworkInput.files || []);
    els.artworkInput.value = '';
    for (const file of files) await addArtworkFile(file); // one at a time keeps each request small and in order
  }

  // ---------- Progress ----------

  // The bar reacts as the customer chooses: 25% each for Step 1, the number of packs and the price.
  let finished = false;
  function refreshProgress() {
    if (finished) return;
    const req = currentRequirements();
    const done = [Boolean(req.leadType), Number(req.quantity) > 0, Number(req.targetUnitPriceCents) > 0].filter(Boolean).length;
    setProgress(done * 25);
    // All three answered: Save and continue is the next move, so it glows.
    if (els.stage1) els.stage1.classList.toggle('is-ready', done === 3);
  }

  function setProgress(percent) {
    const labels = { 0: 'Start', 25: 'Good start', 50: 'Halfway', 75: 'Nearly there', 100: 'Enquiry submitted' };
    els.progress.style.setProperty('--progress', `${percent}%`);
    els.progressBar.setAttribute('aria-valuenow', String(percent));
    els.progressBar.setAttribute('aria-valuetext', `${percent}% — ${labels[percent]}`);
    els.progressText.textContent = `${percent}% · ${labels[percent]}`;
    els.progressSteps.forEach((step) => {
      const value = Number(step.dataset.progressStep);
      step.classList.toggle('is-complete', value <= percent);
      if (value === percent) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
  }

  // ---------- Requirements ----------

  const selectedLeadType = () => els.leadTypes.find((input) => input.checked)?.value || '';

  // "Other" carries the customer's own description from the text box beside it.
  const otherText = () => (els.leadTypeOther ? els.leadTypeOther.value : '');
  const currentRequirements = () => {
    const leadType = selectedLeadType();
    return { ...estimator.getRequirements(), leadType, leadTypeOther: leadType === 'other' ? otherText() : '' };
  };

  function renderSummary(requirements) {
    // Server values when available (it recalculates everything); local estimate while a change is saving.
    const local = P.estimateTargetPrice(requirements.quantity, requirements.targetUnitPriceCents);
    const { packs } = P.packsOf(requirements.quantity);
    const total = requirements.targetTotalCents ?? local.totalCents;
    els.summary('quantity').textContent = `${Q.formatQuantity(requirements.quantity)} pads (${Q.formatQuantity(packs)} packs of 10)`;
    els.summary('unit').textContent = local.unitPriceCents ? P.formatRand(requirements.targetUnitPriceCents) : '—';
    els.summary('pack').textContent = local.packPriceCents ? P.formatRand(requirements.targetPackPriceCents ?? local.packPriceCents) : '—';
    els.summary('total').textContent = total ? P.formatRand(total) : '—';
    const option = S.PACKAGING_OPTIONS.find((o) => o.value === requirements.packagingOption);
    els.summary('packaging').textContent = requirements.packaging
      ? `Yes${option ? ` (${option.short})` : ''}: additional cost, quoted separately`
      : 'No: plain packs';
    els.summary('delivery').textContent = !requirements.delivery
      ? 'Collection from Paarl, by arrangement'
      : requirements.deliveryPoint
        ? `To ${requirements.deliveryPoint}: route confirmed first, additional cost quoted separately`
        : 'Delivery point to be confirmed: additional cost quoted separately';
    els.summary('leadType').textContent = S.describeLeadType(requirements) || '—';
    renderArtwork();
  }

  // ---------- Step 1 ("Which describes you?") lives in the hero: keep a reminder by the Save button ----------

  const step1 = {
    card: document.getElementById('lead-type'),
    status: $('[data-step1-status]'),
    answer: $('[data-step1-answer]'),
    go: $('[data-step1-go]'),
    goLabel: $('[data-step1-go-label]'),
  };

  function renderStep1Status() {
    if (!step1.status) return;
    const checked = els.leadTypes.find((input) => input.checked);
    step1.status.dataset.state = checked ? 'done' : 'missing';
    if (checked) {
      const other = S.cleanText(otherText());
      step1.answer.textContent = checked.value === 'other'
        ? (other ? `Other – ${other}` : 'Other (please specify)')
        : checked.closest('label').textContent.trim();
    }
    step1.goLabel.textContent = checked ? 'Change' : 'Answer Step 1 now';
  }

  /** Scrolls to the Step 1 card, highlights it and puts keyboard focus on the first option. */
  function goToStep1(highlight, focusTarget) {
    if (!step1.card) return;
    step1.card.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
    if (highlight) {
      step1.card.classList.remove('needs-answer');
      void step1.card.offsetWidth; // restart the nudge
      step1.card.classList.add('needs-answer');
    }
    const target = focusTarget || els.leadTypes.find((input) => input.checked) || els.leadTypes[0];
    setTimeout(() => target && target.focus({ preventScroll: true }), prefersReducedMotion() ? 0 : 450);
  }

  function showStage1Error(message, focusTarget) {
    els.stage1Error.textContent = message;
    els.stage1Error.hidden = !message;
    if (focusTarget) focusTarget.focus();
  }

  // ---------- Stage 1: save draft ----------

  async function saveDraft() {
    const requirements = currentRequirements();
    const check = S.validateRequirements(requirements);
    if (!check.ok) {
      if (check.errors.quantity) return showStage1Error(check.errors.quantity, $('[data-qty-input]'));
      if (check.errors.leadType) {
        showStage1Error('Choose what best describes you in Step 1 (we have taken you there), then save again.');
        goToStep1(true);
        return;
      }
      if (check.errors.leadTypeOther) {
        showStage1Error('Tell us what describes you under "Other" in Step 1 (we have taken you there), then save again.');
        goToStep1(true, els.leadTypeOther);
        return;
      }
      if (check.errors.targetUnitPriceCents) return showStage1Error('Choose the price you would like to pay in Step 2 (above R0.00), then save again.', $('[data-pack-price-input]'));
      if (check.errors.deliveryPoint) return showStage1Error(check.errors.deliveryPoint, $('[data-req="deliveryPoint"]'));
      if (check.errors.packagingNotes) return showStage1Error(check.errors.packagingNotes, $('[data-req="packagingNotes"]'));
      if (check.errors.deliveryProximity) return showStage1Error(check.errors.deliveryProximity, $('[data-req="deliveryProximity"]'));
      return showStage1Error('Please check your selections.');
    }
    showStage1Error('');

    if (stage === 'draft') {
      await syncNow();
      revealStage2();
      return;
    }

    draftIdempotencyKey = draftIdempotencyKey || randomKey();
    setBusy(els.saveDraft, true, 'Saving your requirements…');
    try {
      const data = await api('POST', '/leads', { requirements: check.value, idempotencyKey: draftIdempotencyKey });
      writeSession({ reference: data.lead.reference, token: data.editToken });
      draftIdempotencyKey = null;
      enterDraftStage(data.lead);
      flushArtwork(); // files chosen in Step 03 go to Drive now that the draft exists
    } catch (error) {
      showStage1Error(error.message);
    } finally {
      setBusy(els.saveDraft, false);
    }
  }

  function enterDraftStage(lead) {
    stage = 'draft';
    draftCreatedAt = Date.parse(lead.createdAt) || Date.now();
    refreshProgress();
    renderSummary(lead.requirements);
    setSyncStatus('saved');
    els.saveDraft.querySelector('[data-label]').textContent = 'Continue to contact details';
    els.stage1Success.hidden = false;
    // Step 3 stays closed until the visitor presses Continue on the progress bar fixed to the bottom of the screen.
    if (els.stage2.hidden && els.continueBar) els.continueBar.hidden = false;
  }

  function revealStage2() {
    els.stage2.hidden = false;
    if (els.continueBar) els.continueBar.hidden = true;
    els.stage2.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    els.stage2Heading.focus({ preventScroll: true });
  }

  // ---------- Keep the draft in sync when requirements change ----------

  function setSyncStatus(status, message) {
    const text = {
      saving: 'Saving your changes…',
      saved: `Draft saved · Reference ${session ? session.reference : ''}`,
      error: message || 'Your latest changes are not saved yet.',
    }[status];
    els.syncStatus.textContent = text;
    els.syncStatus.dataset.status = status;
  }

  function scheduleSync() {
    renderArtwork(); // the upload box follows the "customize my packs" tick, before and after saving
    if (stage !== 'draft') return;
    const requirements = currentRequirements();
    const syncCheck = S.validateRequirements(requirements);
    if (!syncCheck.ok) {
      setSyncStatus('error', syncCheck.errors.leadTypeOther
        ? 'Tell us what describes you under "Other" in Step 1 to keep your draft up to date.'
        : 'Choose a quantity of at least 1 pad to keep your draft up to date.');
      pendingSync = true;
      clearTimeout(syncTimer);
      return;
    }
    renderSummary(requirements);
    setSyncStatus('saving');
    pendingSync = true;
    clearTimeout(syncTimer);
    // Apps Script answers in 1–3 seconds, so wait a little longer before saving each change.
    syncTimer = setTimeout(syncNow, APPS_SCRIPT ? 1500 : 700);
  }

  function syncNow() {
    clearTimeout(syncTimer);
    if (!pendingSync || stage !== 'draft') return syncPromise || Promise.resolve();
    const requirements = currentRequirements();
    const check = S.validateRequirements(requirements);
    if (!check.ok) return Promise.reject(new Error('Choose a quantity of at least 1 pad before submitting.'));

    pendingSync = false;
    syncPromise = api('PATCH', `/leads/${session.reference}`, { requirements: check.value })
      .then((data) => {
        if (!pendingSync) {
          renderSummary(data.lead.requirements);
          setSyncStatus('saved');
        }
      })
      .catch((error) => {
        pendingSync = true;
        if (error.code === 'not_found') resetToStart('We could not find your saved draft. Please save your requirements again.');
        else setSyncStatus('error', error.message);
        throw error;
      })
      .finally(() => {
        syncPromise = null;
      });
    return syncPromise;
  }

  // ---------- Stage 2: submit ----------

  function clearFieldErrors() {
    $$('[data-error-for]', els.form).forEach((el) => {
      el.textContent = '';
      el.hidden = true;
    });
    $$('[aria-invalid]', els.form).forEach((el) => el.removeAttribute('aria-invalid'));
  }

  function showFieldErrors(errors) {
    let first = null;
    Object.entries(errors).forEach(([name, message]) => {
      const field = els.form.elements.namedItem(name);
      const slot = $(`[data-error-for="${name}"]`, els.form);
      if (slot) {
        slot.textContent = message;
        slot.hidden = false;
      }
      if (field) {
        field.setAttribute('aria-invalid', 'true');
        first = first || field;
      }
    });
    first?.focus();
  }

  function readContact() {
    const f = els.form.elements;
    return {
      fullName: f.fullName.value,
      company: f.company.value,
      location: f.location.value,
      email: f.email.value,
      phone: f.phone.value,
      privacyConsent: f.privacyConsent.checked,
      whatsappConsent: f.whatsappConsent.checked,
    };
  }

  async function submitEnquiry(event) {
    event.preventDefault();
    if (stage !== 'draft' || els.submit.disabled) return;
    clearFieldErrors();
    els.formStatus.textContent = '';

    const contact = readContact();
    const check = S.validateContact(contact);
    if (!check.ok) {
      els.formStatus.textContent = 'Please check the highlighted details.';
      showFieldErrors(check.errors);
      return;
    }

    if (turnstile.enabled && !turnstile.token) {
      els.formStatus.textContent = 'Please complete the security check above the Submit button.';
      return;
    }

    if (artworkFiles.some((f) => f.state === 'uploading')) {
      els.formStatus.textContent = 'Please wait for your files to finish uploading.';
      return;
    }

    setBusy(els.submit, true, 'Submitting your enquiry…');
    try {
      await syncNow();
      const data = await api('POST', `/leads/${session.reference}/submit`, {
        contact,
        website: els.form.elements.website.value,
        turnstileToken: turnstile.token || undefined,
      });
      showConfirmation(data.lead.reference, artworkFiles.filter((f) => f.state === 'saved').length);
    } catch (error) {
      resetTurnstile(); // tokens are single-use
      if (error.code === 'validation') showFieldErrors(error.errors);
      if (error.code !== 'not_found') els.formStatus.textContent = error.message;
    } finally {
      setBusy(els.submit, false);
    }
  }

  function showConfirmation(reference, artworkCount = 0) {
    stage = 'submitted';
    artworkFiles = [];
    if (els.confirmationArtwork) {
      els.confirmationArtwork.hidden = !artworkCount;
      els.confirmationArtwork.textContent = artworkCount
        ? `We received ${artworkCount} artwork file${artworkCount === 1 ? '' : 's'}. You can email more, quoting your reference.`
        : '';
    }
    finished = true;
    setProgress(100);
    writeSession(null);
    els.stage1.hidden = true;
    els.stage2.hidden = true;
    if (els.continueBar) els.continueBar.hidden = true;
    els.confirmationReference.textContent = reference;
    const number = String(config.whatsappNumber || '').replace(/\D/g, '');
    if (number) {
      const text = encodeURIComponent(`Hello PureLine Hygiene, my enquiry reference is ${reference}.`);
      els.whatsapp.href = `https://wa.me/${number}?text=${text}`;
      els.whatsapp.hidden = false;
    }
    els.confirmation.hidden = false;
    els.confirmation.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    $('h3', els.confirmation).focus({ preventScroll: true });
  }

  function resetToStart(message) {
    writeSession(null);
    stage = 'start';
    artworkFiles = [];
    pendingSync = false;
    clearTimeout(syncTimer);
    finished = false;
    refreshProgress();
    els.stage1.hidden = false;
    els.stage2.hidden = true;
    if (els.continueBar) els.continueBar.hidden = true;
    els.stage1Success.hidden = true;
    els.confirmation.hidden = true;
    document.dispatchEvent(new Event('extras:reset'));
    resetTurnstile();
    els.saveDraft.querySelector('[data-label]').textContent = 'Save and continue';
    if (message) showStage1Error(message);
  }

  // ---------- Helpers ----------

  function setBusy(button, busy, label) {
    const labelEl = button.querySelector('[data-label]');
    if (busy) {
      button.dataset.idleLabel = labelEl.textContent;
      labelEl.textContent = label;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      return;
    }
    labelEl.textContent =
      button === els.saveDraft && stage === 'draft' ? 'Continue to contact details' : button.dataset.idleLabel || labelEl.textContent;
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }

  const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ---------- Wiring ----------

  els.saveDraft.addEventListener('click', () => {
    saveDraft().catch((error) => showStage1Error(error.message));
  });
  els.continueBtn?.addEventListener('click', revealStage2);
  els.leadTypes.forEach((input) =>
    input.addEventListener('change', () => {
      showStage1Error('');
      document.getElementById('lead-type')?.classList.remove('needs-answer');
      if (els.leadTypeOther) {
        if (input.value === 'other' && input.checked) els.leadTypeOther.focus();
        else if (input.checked) els.leadTypeOther.value = '';
      }
      renderStep1Status();
      refreshProgress();
      scheduleSync();
    })
  );
  // Clicking or typing in the "Other" box chooses "Other".
  if (els.leadTypeOther) {
    const otherRadio = els.leadTypes.find((input) => input.value === 'other');
    const chooseOther = () => {
      if (otherRadio && !otherRadio.checked) {
        otherRadio.checked = true;
        showStage1Error('');
        document.getElementById('lead-type')?.classList.remove('needs-answer');
      }
    };
    els.leadTypeOther.addEventListener('focus', () => {
      chooseOther();
      renderStep1Status();
    });
    els.leadTypeOther.addEventListener('input', () => {
      chooseOther();
      renderStep1Status();
      scheduleSync();
    });
  }
  estimator.subscribe(() => { refreshProgress(); scheduleSync(); });
  els.form.addEventListener('submit', submitEnquiry);
  els.artworkInput?.addEventListener('change', onArtworkPicked);
  els.editRequirements.addEventListener('click', () => {
    document.getElementById('quantity-step').scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    estimator.focusQuantity();
  });
  els.newEnquiry.addEventListener('click', () => {
    els.form.reset();
    resetToStart();
    document.getElementById('quantity-step').scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    estimator.focusQuantity();
  });

  // A link such as ./?type=procurement (from the procurement page) pre-selects that Step 1 option.
  function preselectFromAddress() {
    let type = '';
    try { type = new URLSearchParams(window.location.search).get('type') || ''; } catch { type = ''; }
    if (!S.getLeadType(type)) return;
    const input = els.leadTypes.find((option) => option.value === type);
    if (input && !els.leadTypes.some((option) => option.checked)) {
      input.checked = true;
      renderStep1Status();
    }
  }

  // Restore a saved draft (e.g. after a page refresh) so the customer does not lose it.
  async function restore() {
    refreshProgress();
    if (!session) {
      preselectFromAddress();
      return;
    }
    try {
      const { lead } = await api('GET', `/leads/${session.reference}`);
      if (lead.status !== 'DRAFT') {
        showConfirmation(lead.reference);
        return;
      }
      estimator.setRequirements(lead.requirements);
      if (lead.requirements.packaging || lead.requirements.delivery) document.dispatchEvent(new Event('extras:reveal'));
      els.leadTypes.forEach((input) => {
        input.checked = input.value === lead.requirements.leadType;
      });
      if (els.leadTypeOther) els.leadTypeOther.value = lead.requirements.leadTypeOther || '';
      renderStep1Status();
      artworkFiles = (lead.artwork || []).map((f) => ({ name: f.name, size: f.size, state: 'saved', message: '' }));
      enterDraftStage(lead);
      pendingSync = false;
    } catch (error) {
      if (error.code === 'not_found') writeSession(null);
    }
  }

  step1.go?.addEventListener('click', () => goToStep1(false));
  renderStep1Status();
  restore();
  initTurnstile();
})();
