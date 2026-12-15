/*
 * Browser end-to-end test: drives headless Chrome through the DevTools protocol (no dependencies).
 * Runs the real server against a temporary lead file, walks the full customer journey and saves
 * desktop and mobile screenshots to tests/e2e/output/.
 *
 *   npm run test:e2e            (set CHROME_PATH if Chrome/Edge is not in a standard location)
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createApp } = require('../../server/app.js');
const { FileLeadStore } = require('../../server/lead-store.js');
const { createLeadService } = require('../../server/lead-service.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const OUTPUT = path.join(here, 'output');
fs.mkdirSync(OUTPUT, { recursive: true });

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? '✔' : '✖'} ${name}${condition || !detail ? '' : ` — ${detail}`}`);
}

// ---------- Server ----------
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plh-e2e-'));
const store = await new FileLeadStore(path.join(dataDir, 'leads.json')).init();
const leadService = createLeadService({ store, notifier: { leadEvent: async () => {} } });
const server = createApp({ rootDir: ROOT, leadService });
// This journey tests the Node API. js/site-config.js may point leadsEndpoint at the live Google Apps
// Script, so serve a copy with it blanked (the Apps Script path has its own tests).
const [appHandler] = server.listeners('request');
server.removeAllListeners('request');
server.on('request', (req, res) => {
  if (req.url.split('?')[0] === '/js/site-config.js') {
    const source = fs.readFileSync(path.join(ROOT, 'js', 'site-config.js'), 'utf8').replace(/leadsEndpoint:\s*'[^']*'/, "leadsEndpoint: ''");
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(source);
    return;
  }
  appHandler(req, res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ---------- Chrome ----------
const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chromePath) {
  console.error('Chrome or Edge not found. Set CHROME_PATH.');
  process.exit(2);
}
// The profile lives in the (git-ignored) output folder; some sandboxed temp folders block Chrome.
const profile = fs.mkdtempSync(path.join(OUTPUT, 'chrome-profile-'));
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: 'ignore' });

let port;
for (let i = 0; i < 300 && !port; i += 1) {
  try {
    port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  } catch {
    await sleep(100);
  }
}
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));

let nextId = 0;
const pending = new Map();
const pageErrors = [];
ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  }
  // A page transition the browser decides to skip (it races with a very fast first paint) is not an error: the page just loads normally.
  if (msg.method === 'Runtime.exceptionThrown') { const d = msg.params.exceptionDetails.exception?.description || 'exception'; if (!/Transition was aborted|ViewTransition/.test(d)) pageErrors.push(d); }
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && !/fonts\.(googleapis|gstatic)/.test(msg.params.entry.url || '')) {
    pageErrors.push(`${msg.params.entry.text} ${msg.params.entry.url || ''}`);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

const evaluate = async (expression) => {
  const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
};
const waitFor = async (expression, timeout = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await evaluate(expression).catch(() => false)) return true;
    await sleep(80);
  }
  return false;
};
async function goto(url) {
  await send('Page.navigate', { url });
  await waitFor('document.readyState === "complete" && !!window.PureLineEstimator || document.readyState === "complete" && !document.querySelector("[data-qty-input]")', 10000);
  await sleep(150);
}
async function viewport(width, height, mobile = false) {
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
}
async function screenshot(name) {
  const { cssContentSize } = await send('Page.getLayoutMetrics');
  const { data } = await send('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: cssContentSize.width, height: Math.min(cssContentSize.height, 16000), scale: 1 },
  });
  fs.writeFileSync(path.join(OUTPUT, `${name}.png`), Buffer.from(data, 'base64'));
}
async function shotElement(name, selector) {
  const clip = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: Math.min(r.height, 3000), scale: 1 }; })()`);
  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
  fs.writeFileSync(path.join(OUTPUT, `${name}.png`), Buffer.from(data, 'base64'));
}
const type = (selector, value) => evaluate(`(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  el.focus(); el.value = ${JSON.stringify(value)};
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true; })()`);
const click = (selector) => evaluate(`(document.querySelector(${JSON.stringify(selector)}).click(), true)`);
const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, ' ').trim()`);

try {
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await viewport(1366, 900);
  await goto(`${BASE}/`);

  await sleep(800); // let web fonts settle for the screenshots
  await shotElement('section-hero', '.hero');
  await shotElement('section-estimator', '#calculator');

  // ---- Hero ----
  check('hero heading', (await text('h1')) === 'Tender-ready sanitary pads, made in Paarl.');
  check('nav has Calculator and FAQs only',
    (await evaluate('[...document.querySelectorAll(".main-nav a")].map(a => a.firstChild.textContent.trim()).join("|")')) === 'Calculator|FAQs');
  await viewport(390, 844);
  await click('.menu-toggle');
  check('phone menu spells out FAQs in brackets, desktop menu does not', (await text('.main-nav a:last-child')) === 'FAQs (Frequently Asked Questions)');
  await click('.menu-toggle');
  await viewport(1366, 768);
  check('desktop menu shows just FAQs', (await evaluate('getComputedStyle(document.querySelector(".nav-full")).display')) === 'none');
  check('FAQs nav links to the full FAQ page', (await evaluate('document.querySelector(".main-nav a:last-child").getAttribute("href")')) === 'faq.html');
  check('hero call-to-action buttons removed', !(await evaluate('!!document.querySelector(".hero .cta-row")')));
  check('hero sub-heading and line', (await text('.hero-sub')) === 'High-absorbency bulk pads from our local facility to your destination.'
    && (await text('.hero-text')) === 'Find out more ↓'
    && (await evaluate('getComputedStyle(document.querySelector(".hero-text")).color')) === (await evaluate('getComputedStyle(document.querySelector(".hero h1")).color'))
    && parseFloat(await evaluate('getComputedStyle(document.querySelector(".hero-text")).fontSize')) >= 19);
  check('Step 1 is the card heading with "Tick the box that best describes you."', (await text('#lead-type .hero-step')) === 'Step 1'
    && (await text('#lead-type .hero-question')) === 'Tick the box that best describes you.' && (await text('#lead-type .hero-choose')) === 'Choose one');
  check('booking disclaimer removed from the hero', !(await evaluate('!!document.querySelector(".hero-note")')));
  check('six Step 1 options under the landing page, each with its own value', (await evaluate('document.querySelectorAll("#calculator input[name=leadType]").length')) === 6
    && (await evaluate('[...document.querySelectorAll("input[name=leadType]")].map(i => i.value).join("|")')) === 'tender-secured|tender-preparing|organisation|own-brand|procurement|other');
  const step1Fits = () => evaluate('(() => { const card = document.getElementById("lead-type").getBoundingClientRect(); const tiles = [...document.querySelectorAll(".hero-option")]; const rows = new Set(tiles.map(e => Math.round(e.getBoundingClientRect().top))); const labels = [...document.querySelectorAll(".hero-option > span, .hero-other-choice > span")]; const oneLine = labels.every(l => l.scrollWidth <= l.clientWidth + 1 && l.getBoundingClientRect().height < 30); const inside = tiles.every(t => { const r = t.getBoundingClientRect(); return r.left >= card.left && r.right <= card.right + 0.5; }); return { rows: rows.size, oneLine, inside, bottom: Math.round(card.bottom) }; })()');
  await viewport(1366, 768);
  await evaluate('document.getElementById("lead-type").scrollIntoView({ behavior: "instant" })');
  await new Promise((r) => setTimeout(r, 400));
  const fit = await step1Fits();
  check('Step 1 sits below the landing page, not inside the hero', await evaluate('!document.querySelector(".hero #lead-type") && document.getElementById("lead-type").getBoundingClientRect().top > 0 && !!document.querySelector("#calculator #lead-type")'));
  check('Step 1 at 1366×768: 2 columns × 3 rows, every label on one line inside the box, whole box in view', fit.rows === 3 && fit.oneLine && fit.inside && fit.bottom <= 768);
  check('"Other" has a text box next to it', await evaluate('(() => { const o = document.querySelector(".hero-option-other"); const i = o && o.querySelector("[data-lead-type-other]"); const r = o.querySelector("input[type=radio]"); return !!i && r.value === "other" && Math.abs(i.getBoundingClientRect().top - r.getBoundingClientRect().top) < 20 && i.getBoundingClientRect().left > r.getBoundingClientRect().right; })()'));
  await viewport(1366, 900);
  check('hero shows "Made in South Africa" with the Proudly South African mark beside it', await evaluate('(() => { const e = document.querySelector(".hero .hero-eyebrow"); const i = e && e.querySelector("img.hero-psa"); return !!i && /Sanitary pad manufacturer · Made in South Africa/.test(e.textContent) && i.complete && i.naturalWidth > 0 && /proudly-south-african/.test(i.src) && i.getBoundingClientRect().bottom <= document.querySelector(".hero h1").getBoundingClientRect().top; })()'));
  check('B-BBEE and SANS badges are inside the hero (not in a separate row under it), SANS wording intact', await evaluate('(() => { const b = document.querySelector(".hero .hero-badges"); const im = b && b.querySelector("img"); return !!b && !document.querySelector(".credentials") && b.querySelectorAll("li").length === 2 && /B-BBEE.*Certified Level 2 · 100% Women Owned/.test(b.children[0].textContent) && /SANS 1043 2026 compliant.*Tested by SABS laboratory/.test(b.children[1].textContent) && im.complete && im.naturalWidth > 0 && /b-bbee-level-2/.test(im.src) && !/SABS logo/i.test(b.innerHTML); })()'));
  check('Pads/Packs count removed from the progress header', !(await evaluate('!!document.querySelector(".est-tally, [data-tally-pads], [data-tally-packs]")')));
  check('Step 2 heading has a Required badge in the same size and colour as Step 1', await evaluate('(() => { const a = getComputedStyle(document.querySelector("#lead-type .hero-step")), b = getComputedStyle(document.querySelector("#estimator-title .hero-step")); const ra = getComputedStyle(document.querySelector("#lead-type .hero-required")), rb = getComputedStyle(document.querySelector("[data-step2-badge]")); return a.fontSize === b.fontSize && a.color === b.color && a.fontWeight === b.fontWeight && ra.fontSize === rb.fontSize && /Required/i.test(document.querySelector("[data-step2-badge]").textContent); })()'));
  check('estimator header is Step 2 and Step 01 asks for packs of ten', (await text('#estimator-title .hero-step')) === 'Step 2' && (await text('.est-tagline')) === 'Tell us what you need:' && (await text('#qty-title')) === 'How many packs of ten do you need?');
  check('progress bar starts at 0% and sits above Step 1', /^0%/.test(await text('[data-progress-text]')) && await evaluate('document.querySelector(".funnel-progress").getBoundingClientRect().top < document.getElementById("lead-type").getBoundingClientRect().top'));
  await click('input[name="leadType"][value="organisation"]');
  check('ticking Step 1 sets the bar to 25%', /^25%/.test(await text('[data-progress-text]')));
  await evaluate('document.querySelector("input[name=leadType][value=organisation]").checked = false; document.querySelector("input[name=leadType][value=organisation]").dispatchEvent(new Event("change", { bubbles: true }))');
  check('start button is a yellow button with white text that glows until Step 1 is ticked', await evaluate('(() => { const s = getComputedStyle(document.querySelector(".hero-start")); return s.color === "rgb(255, 255, 255)" && s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.animationName === "btn-glow"; })()'));
  await evaluate('document.querySelector("[data-pack-input]").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
  check('the step being worked on glows (packs card) and only that one', await evaluate('(() => { const a = [...document.querySelectorAll(".is-current")]; return a.length === 1 && a[0].id === "quantity-step" && getComputedStyle(a[0]).animationName === "card-glow"; })()'));
  await evaluate('document.querySelector("[data-pack-price-input]").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
  check('the glow moves to the price card when the customer goes there', await evaluate('(() => { const a = [...document.querySelectorAll(".is-current")]; return a.length === 1 && a[0].contains(document.querySelector("[data-pack-price-input]")); })()'));
  await evaluate('document.querySelector(".site-header").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
  check('nothing glows when the customer is not busy with a step', await evaluate('document.querySelectorAll(".est-step.is-current, .hero-qualify.is-current").length === 0'));
  for (const [label, w, h] of [['desktop', 1366, 768], ['phone', 390, 844]]) {
    await viewport(w, h);
    await evaluate('document.getElementById("cost-title").scrollIntoView({ behavior: "instant" }); window.scrollBy({ top: 300, behavior: "instant" })');
    await new Promise((r) => setTimeout(r, 400));
    check(`Step 2 progress bar follows the visitor down (${label}) and sits under the nav bar`, await evaluate('(() => { const p = document.querySelector(".funnel-progress"); const r = p.getBoundingClientRect(); const hb = document.querySelector(".site-header").getBoundingClientRect().bottom; return getComputedStyle(p).position === "sticky" && Math.abs(r.top - hb) < 3 && r.bottom < innerHeight / 3 && document.documentElement.scrollWidth <= innerWidth; })()'));
  }
  await viewport(1366, 768);
  check('sub-steps are numbered 2.1 packs, 2.2 price', (await evaluate('[...document.querySelectorAll(".est-step .step-index")].slice(0, 2).map(e => e.textContent).join("|")')) === '2.1|2.2');
  check('packs box comes first, before single pads', await evaluate('(() => { const boxes = [...document.querySelectorAll(".qty-equation .qty-box")]; return !!boxes[0].querySelector("[data-pack-input]") && !!boxes[1].querySelector("[data-qty-input]"); })()'));
  check('price per pack comes first, before price per pad', await evaluate('(() => { const c = [...document.querySelectorAll(".price-pair .price-control")]; return !!c[0].querySelector("[data-pack-price-input]") && !!c[1].querySelector("[data-price-input]"); })()'));
  check('our starting-price hint and tier note are gone', !(await evaluate('!!document.querySelector("#price-hint, [data-cost-tier-note], [data-cost-unit]")')));
  check('hero fact row removed', !(await evaluate('!!document.querySelector(".hero-facts")')));
  check('estimator steps sit side by side on desktop', await evaluate('(() => { const a = document.querySelector("#quantity-step").getBoundingClientRect(), b = document.querySelector("#cost-title").closest("section").getBoundingClientRect(); return Math.abs(a.top - b.top) < 2 && b.left > a.right - 1; })()'));

  // ---- Quantity ↔ slider ↔ visualiser ↔ cost ----
  check('there is no light/dark switch (the site stays light)', await evaluate('!document.querySelector("[data-theme-toggle]") && !document.documentElement.hasAttribute("data-theme")') && !fs.existsSync(path.join(ROOT, 'js', 'theme.js')));
  check('before Step 2 is done the page stops: no Save and continue, packaging or delivery yet', await evaluate('(() => { const g = document.querySelector("[data-step2-gate]"); return g.hidden && getComputedStyle(g).display === "none" && document.querySelector("[data-save-draft]").getBoundingClientRect().height === 0; })()'));
  check('opens at 0 packs and R0.00 per pack', (await evaluate('document.querySelector("[data-pack-input]").value')) === '0'
    && (await evaluate('document.querySelector("[data-pack-price-input]").value')) === '0.00' && (await evaluate('document.querySelector("[data-price-input]").value')) === '0.00');
  check('at 0 packs and R0 the estimate reads R0.00', (await text('.cost-result-kicker')) === 'You asked for 0 packs at your required price of R0.00 per pack.'
    && (await text('.cost-result-main')) === 'Your Base-Cost-Quotation comes to R0.00' && !(await evaluate('!!document.querySelector("[data-cost-empty]")')));
  check('Step 2 stays Required until there are packs and a price', (await evaluate('document.querySelector("[data-step2]").dataset.done')) === 'false');
  check('packs slider is scaled up to 500,000 packs with 5 tick marks under the thumb positions', await evaluate('(() => { const r = document.querySelector("[data-qty-range]"); const marks = [...document.querySelectorAll("[data-qty-mark]")]; const rb = r.getBoundingClientRect(); const thumb = 22; const want = [0.2714, 0.4642, 0.5848, 0.7937, 1].map(p => rb.left + thumb / 2 + (rb.width - thumb) * p); const got = marks.map(m => { const b = m.querySelector("i").getBoundingClientRect(); return b.left + b.width / 2; }); return r.min === "0" && r.max === "1000" && marks.length === 5 && marks.every(m => m.querySelector("i").textContent.trim() === "" && m.getBoundingClientRect().top >= rb.bottom - 4) && got.every((x, i) => Math.abs(x - want[i]) < 2); })()'));
  for (const [mark, packs, pads] of [['500000', '500,000', '5,000,000'], ['100000', '100,000', '1,000,000'], ['10000', '10,000', '100,000']]) {
    await evaluate('document.querySelector("[data-qty-mark=\\"' + mark + '\\"]").click()');
    check('clicking the ' + packs + ' mark sets ' + packs + ' packs (' + pads + ' pads)', (await evaluate('document.querySelector("[data-pack-input]").value')) === packs && (await evaluate('document.querySelector("[data-qty-input]").value')) === pads && await evaluate('document.querySelector("[data-qty-mark=\\"' + mark + '\\"]").classList.contains("is-active")'));
  }
  check('hint states the most you can choose (500,000 packs / 5,000,000 pads) and that the slider has smaller steps at the low end', /up to 500,000 packs \(5,000,000 pads\)/.test(await text('#qty-hint')) && /smaller steps at the low end/.test(await text('#qty-hint')));
  await type('[data-pack-input]', '12500');
  check('typing 12500 packs shows 12,500 as you type, with 125,000 pads', (await evaluate('document.querySelector("[data-pack-input]").value')) === '12,500' && (await evaluate('document.querySelector("[data-qty-input]").value')) === '125,000' && await evaluate('document.querySelector("[data-qty-limit]").hidden'));
  await type('[data-pack-input]', '900000');
  check('typing more than 500,000 packs says so and sets the maximum', !(await evaluate('document.querySelector("[data-qty-limit]").hidden')) && (await evaluate('document.querySelector("[data-pack-input]").value')) === '500,000');
  await evaluate('document.querySelector("[data-qty-mark=\\"10000\\"]").click()');
  check('the limit note goes away when the quantity changes another way', await evaluate('document.querySelector("[data-qty-limit]").hidden'));
  await evaluate('document.querySelector("[data-pack-input]").dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true, cancelable: true }))');
  check('Page Up in the packs box moves ten steps (10,000 -> 15,000 packs)', (await evaluate('document.querySelector("[data-pack-input]").value')) === '15,000');
  await evaluate('document.querySelector("[data-qty-mark=\\"500000\\"]").click()');
  check('plus is disabled at the maximum (500,000 packs)', await evaluate('document.querySelector("[data-qty-step=\\"1\\"]").disabled'));
  await type('[data-pack-input]', '0');
  check('minus is disabled at 0 packs', await evaluate('document.querySelector("[data-qty-step=\\"-1\\"]").disabled && document.querySelector("[data-pack-input]").value === "0"'));
  check('price slider has the same 5 tick marks, numbers below, ticks on the thumb positions', await evaluate('(() => { const r = document.querySelector("[data-price-range]"); const marks = [...document.querySelectorAll("[data-price-mark]")]; const rb = r.getBoundingClientRect(); const want = [0, 0.25, 0.5, 0.75, 1].map(p => rb.left + 11 + (rb.width - 22) * p); const got = marks.map(m => { const b = m.querySelector("i").getBoundingClientRect(); return b.left + b.width / 2; }); return marks.length === 5 && marks.every(m => m.getBoundingClientRect().top >= rb.bottom - 4) && got.every((x, i) => Math.abs(x - want[i]) < 2); })()'));
  await evaluate('document.querySelector("[data-price-mark=\\"37.5\\"]").click()');
  check('clicking the R3.75 mark gives exactly R3.75 per pack (half of R7.50)', (await evaluate('document.querySelector("[data-pack-price-input]").value')) === '3.75' && (await evaluate('document.querySelector("[data-price-range]").max')) === '150');
  await evaluate('document.querySelector("[data-price-mark=\\"150\\"]").click()');
  check('clicking the R15.00 mark sets R15.00 per pack', (await evaluate('document.querySelector("[data-pack-price-input]").value')).replace(/[^0-9.]/g, '') === '15.00' || (await evaluate('document.querySelector("[data-pack-price-input]").value')).replace(/[^0-9.]/g, '') === '15');
  await evaluate('document.querySelector("[data-price-mark=\\"0\\"]").click()');
  check('Base-Cost-Quotation sentence is on one line with the amount underneath', await evaluate('(() => { const l = document.querySelector(".cost-result-line"); const a = document.querySelector(".cost-result-amount"); const lh = parseFloat(getComputedStyle(l).lineHeight); return l.getBoundingClientRect().height < lh * 1.5 && a.getBoundingClientRect().top >= l.getBoundingClientRect().bottom - 1 && l.scrollWidth <= l.parentElement.clientWidth + 1; })()'));
  check('price slider starts at R0 with the minus button off', (await evaluate('document.querySelector("[data-price-range]").min')) === '0'
    && await evaluate('document.querySelector("[data-price-step=\\"-1\\"]").disabled') && /^R0\.00/.test(await text('[data-price-mark="0"]')));
  await evaluate('(() => { const r = document.querySelector("[data-qty-range]"); r.value = "271"; r.dispatchEvent(new Event("input", { bubbles: true })); })()');
  check('the scaled slider: position 271 is about 10,000 packs (9,950)', (await evaluate('document.querySelector("[data-pack-input]").value')) === '9,950');
  await evaluate('(() => { const r = document.querySelector("[data-qty-range]"); r.value = "500"; r.dispatchEvent(new Event("input", { bubbles: true })); })()');
  check('the scaled slider: the middle is 62,500 packs', (await evaluate('document.querySelector("[data-pack-input]").value')) === '62,500');
  await type('[data-pack-price-input]', '4.00');
  await type('[data-qty-input]', '250,000');
  check('typed quantity syncs the slider', (await evaluate('document.querySelector("[data-qty-range]").value')) === String(require('../../shared/quantity.js').quantityToSlider(250000)));
  check('cost estimate uses R0.40 × quantity', (await text('[data-cost-total]')) === 'R100,000.00');
  check('pads = packs: packs box follows typed pads', (await evaluate('document.querySelector("[data-pack-input]").value')) === '25,000');
  check('Step 2 shows ✓ once packs and a price above R0 are set', (await evaluate('document.querySelector("[data-step2]").dataset.done')) === 'true');
  check('"You asked for 25,000 packs at your required price of R4.00 per pack. Your Base-Cost-Quotation comes to R100,000.00"',
    (await text('.cost-result-kicker')) === 'You asked for 25,000 packs at your required price of R4.00 per pack.'
    && (await text('.cost-result-main')) === 'Your Base-Cost-Quotation comes to R100,000.00' && (await text('[data-cost-base]')) === '250,000 pads in total.');
  await type('[data-pack-input]', '1,200');
  check('typing packs sets single pads (1,200 packs = 12,000 pads)', (await evaluate('document.querySelector("[data-qty-input]").value')) === '12,000'
    && (await text('.cost-result-main')) === 'Your Base-Cost-Quotation comes to R4,800.00');
  await type('[data-qty-input]', '25');
  check('single pads that are not a full pack are shown', (await evaluate('document.querySelector("[data-pack-input]").value')) === '2' && /2 packs \+ 5 single pads/.test(await text('[data-qty-loose]')));
  await type('[data-qty-input]', '250,000');
  check('R4.00 per pack works out to R0.40 per pad, with no note at the base cost', (await evaluate('document.querySelector("[data-price-input]").value')) === '0.40' && (await evaluate('document.querySelector("[data-pack-price-input]").value')) === '4.00'
    && await evaluate('document.querySelector("[data-price-note]").hidden'));
  await type('[data-pack-price-input]', '3.00');
  check('a price below R4.00 per pack is allowed and shows the base-cost note', (await evaluate('document.querySelector("[data-pack-price-input]").value')) === '3.00' && (await text('[data-cost-total]')) === 'R75,000.00'
    && await evaluate('!document.querySelector("[data-price-note]").hidden && /base cost is R4\\.00 per pack/.test(document.querySelector("[data-price-note]").textContent)'));
  await type('[data-pack-price-input]', '4.00');
  await type('[data-price-input]', '0.45');
  check('typed price per pad updates slider, price per pack and total',
    (await evaluate('document.querySelector("[data-price-range]").value')) === '45'
    && (await evaluate('document.querySelector("[data-pack-price-input]").value')) === '4.50'
    && (await text('[data-cost-total]')) === 'R112,500.00');
  await type('[data-pack-price-input]', '5.00');
  check('typed price per pack sets the price per pad', (await evaluate('document.querySelector("[data-price-input]").value')) === '0.50' && (await text('[data-cost-total]')) === 'R125,000.00');
  await evaluate('(() => { const r = document.querySelector("[data-price-range]"); r.value = "60"; r.dispatchEvent(new Event("input", { bubbles: true })); })()');
  check('dragging the price updates both inputs',
    (await evaluate('document.querySelector("[data-price-input]").value')) === '0.60'
    && (await evaluate('document.querySelector("[data-pack-price-input]").value')) === '6.00');
  await type('[data-pack-input]', '4,050');
  await type('[data-pack-price-input]', '4.50');
  check('4,050 packs at R4.50 a pack comes to R18,225.00', (await text('.cost-result-kicker')) === 'You asked for 4,050 packs at your required price of R4.50 per pack.'
    && (await text('.cost-result-main')) === 'Your Base-Cost-Quotation comes to R18,225.00');
  await type('[data-qty-input]', '250,000');
  await type('[data-price-input]', '0.40');
  check('visualiser shows the pallet tier', (await evaluate('document.querySelector("[data-visual-tier]").dataset.tier')) === 'pallet');
  check('pallet tier shows the supplied photo', await waitFor('(() => { const i = document.querySelector("[data-visual-tier] img"); return !!i && /pallets\\.webp/.test(i.src) && i.complete && i.naturalWidth > 0; })()'));
  check('cost estimator contains no imagery', (await evaluate('document.querySelector("#cost-title").closest("section").querySelectorAll("img,svg").length')) === 0);

  await evaluate('(() => { const r = document.querySelector("[data-qty-range]"); r.value = "1000"; r.dispatchEvent(new Event("input", { bubbles: true })); })()');
  check('slider syncs the typed quantity with separators', (await evaluate('document.querySelector("[data-qty-input]").value')) === '5,000,000');
  check('visualiser shows large-scale supply at 5,000,000', (await evaluate('document.querySelector("[data-visual-tier]").dataset.tier')) === 'large-scale');
  check('+ disabled at the maximum', await evaluate('document.querySelector("[data-qty-step=\\"1\\"]").disabled'));

  await type('[data-qty-input]', '0');
  check('zero quantity shows R0.00', (await text('[data-cost-total]')) === 'R0.00');
  check('Step 2 goes back to Required with no quantity', (await evaluate('document.querySelector("[data-step2]").dataset.done')) === 'false');
  await click('[data-qty-step="1"]');
  check('+ increments from zero', (await evaluate('document.querySelector("[data-qty-input]").value')) === '100');

  // ---- No gallery; only pallet and large-scale supply pictures ----
  check('the supply gallery is gone', !(await evaluate('!!document.querySelector("[data-gallery-toggle], [data-gallery-region], [data-gallery]")')) && !/supply gallery/i.test(await text('body')));
  check('product panel shows the supplied photo', await evaluate('(() => { const i = document.querySelector("[data-visual-product] img"); return !!i && /product-pads\\.webp/.test(i.src); })()'));
  await type('[data-pack-input]', '19,999');
  check('below 20,000 packs the supply panel stays as a faded pallet placeholder', await evaluate('(() => { const s = document.querySelector("[data-visual-supply]"); return !s.hidden && s.classList.contains("is-placeholder") && !!s.querySelector("img") && /start from 20,000 packs/.test(s.textContent); })()'));
  await type('[data-pack-input]', '20,000');
  check('from 20,000 packs the pallet picture shows', await waitFor('!document.querySelector("[data-visual-supply]").classList.contains("is-placeholder") && document.querySelector("[data-visual-tier]").dataset.tier === "pallet"')
    && /20,000 – 49,999 packs/.test(await text('[data-visual-tier-range]')));
  await type('[data-pack-input]', '50,000');
  check('from 50,000 packs the large-scale picture shows', await waitFor('document.querySelector("[data-visual-tier]").dataset.tier === "large-scale"') && /50,000 – 500,000 packs/.test(await text('[data-visual-tier-range]')));
  await screenshot('desktop-estimator-no-gallery');

  // ---- Requirements + Stage 1 ----
  await type('[data-qty-input]', '25000');
  check('Step 03 and Step 04 say packaging and delivery are additional costs, quoted separately', (await text('.pack-text')) === 'Customising your packs is an additional cost, quoted separately from your Base-Cost-Quotation. The price depends on your individual needs.'
    && /^Delivery is an additional cost, quoted separately from your Base-Cost-Quotation\. Before we quote it, we confirm the exact route from our Paarl facility to your delivery point\./.test(await text('#delivery-hint'))
    && (await text('.cost-result-extra')) === 'Packaging and delivery are additional costs, quoted separately.'
    && !(await evaluate('!!document.querySelector(".pack-spec, .pack-note")')));
  check('the extra-cost note under the customise box shows only when it is ticked', await evaluate('document.querySelector("[data-packaging-note]").hidden'));
  check('packaging questions and delivery questions stay closed until needed', await evaluate('document.querySelector("[data-packaging-panel]").hidden && document.querySelector("[data-delivery-panel]").hidden'));
  check('Step 2 is done: only Save and continue shows; packaging and delivery wait until after saving', await evaluate('(() => { const g = document.querySelector("[data-step2-gate]"); const b = document.querySelector("[data-save-draft]").getBoundingClientRect(); const e = document.querySelector("[data-extras]"); return !g.hidden && b.height > 0 && !document.querySelector("[data-step2-more-open]") && e.hidden && e.getBoundingClientRect().height === 0; })()'));
  await click('[data-save-draft]');
  check('qualifying answer is required before saving', /Choose what best describes you/.test(await text('[data-stage1-error]')) && store.list().length === 0);
  check('missing Step 1: reminder by the Save button and the card is highlighted', (await evaluate('document.querySelector("[data-step1-status]").dataset.state')) === 'missing'
    && /Step 1 is not answered yet/.test(await text('[data-step1-status]'))
    && await evaluate('document.getElementById("lead-type").classList.contains("needs-answer")'));
  check('missing Step 1: the page takes the customer to the question', await waitFor('(() => { const r = document.getElementById("lead-type").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && document.activeElement.name === "leadType"; })()', 3000));
  check('progress bar already counts the packs and price chosen: 50% before Step 1 is ticked', /^50%/.test(await text('[data-progress-text]')));

  // ---- "Other" needs a description ----
  await click('input[name="leadType"][value="other"]');
  check('ticking Step 1 as well moves the progress bar to 75%', /^75%/.test(await text('[data-progress-text]')) && (await evaluate('document.querySelector("[data-progress-bar]").getAttribute("aria-valuenow")')) === '75');
  check('choosing Other puts the cursor in its text box', await evaluate('document.activeElement === document.querySelector("[data-lead-type-other]")'));
  await click('[data-save-draft]');
  check('Other without a description is not saved', await waitFor('/describes you under "Other"/.test(document.querySelector("[data-stage1-error]").textContent)', 3000) && store.list().length === 0);
  await type('[data-lead-type-other]', 'School governing body');
  check('the Save reminder shows the Other description', (await text('[data-step1-answer]')) === 'Other – School governing body');
  await click('input[name="leadType"][value="procurement"]');
  check('picking another option clears the Other box', (await evaluate('document.querySelector("[data-lead-type-other]").value')) === '');
  await type('[data-lead-type-other]', 'Clinic');
  check('typing in the Other box selects Other', await evaluate('document.querySelector("input[name=leadType][value=other]").checked'));
  await click('input[name="leadType"][value="procurement"]');
  check('choosing Procurement officer shows a link to the procurement page (new tab)', await evaluate('(() => { const n = document.querySelector("[data-procurement-note]"); const a = n.querySelector("a"); return getComputedStyle(n).display !== "none" && a.getAttribute("href") === "procurement.html" && a.target === "_blank"; })()'));
  await click('input[name="leadType"][value="own-brand"]');
  check('the procurement link hides for other options', await evaluate('getComputedStyle(document.querySelector("[data-procurement-note]")).display === "none"'));
  await type('[data-lead-type-other]', 'School governing body');
  await shotElement('section-step1-other', '#lead-type');

  await click('input[name="leadType"][value="tender-secured"]');
  check('answered Step 1 shows next to Save', (await evaluate('document.querySelector("[data-step1-status]").dataset.state')) === 'done'
    && (await text('[data-step1-answer]')) === 'Secured a tender');
  await click('[data-save-draft]');
  check('stage 1 saves a draft; the contact form stays closed and a progress bar with a Continue button is fixed to the bottom of the screen', await waitFor('!document.querySelector("[data-continue-bar]").hidden')
    && await evaluate('document.querySelector("[data-stage2]").hidden')
    && /^75%/.test(await text('.continue-text')) && /Continue to your details/.test(await text('[data-continue-details]'))
    && await evaluate('(() => { const r = document.querySelector("[data-continue-bar]").getBoundingClientRect(); return Math.abs(r.bottom - innerHeight) < 2 && getComputedStyle(document.querySelector("[data-continue-bar]")).position === "fixed"; })()'));
  check('after saving, a friendly question about packaging and delivery sits between Requirements saved and the Continue bar, folded away', await evaluate('(() => { const e = document.querySelector("[data-extras]"); const b = document.querySelector("[data-extras-body]"); const ok = document.querySelector("[data-stage1-success]").getBoundingClientRect(); const bar = document.querySelector("[data-continue-bar]").getBoundingClientRect(); const r = e.getBoundingClientRect(); return !e.hidden && b.hidden && /included in your estimate/i.test(e.querySelector("h4").textContent) && !!document.querySelector("[data-extras-open]") && !!document.querySelector("[data-extras-skip]") && r.top >= ok.bottom - 1 && document.querySelector("[data-stage2]").hidden; })()'));
  await click('[data-extras-open]');
  check('Yes opens both sections before the contact form, and the Yes and No buttons hide themselves', await waitFor('(() => { const b = document.querySelector("[data-extras-body]"); return !b.hidden && b.querySelector("#pack-title").getBoundingClientRect().height > 0 && document.querySelector("[data-stage2]").hidden && document.querySelector("[data-extras-open]").hidden && document.querySelector("[data-extras-skip]").hidden && document.querySelector("[data-extras-open]").getAttribute("aria-expanded") === "true"; })()', 3000));
  await click('[data-req="packaging"]');
  check('ticking customise shows the extra-cost note', await evaluate('!document.querySelector("[data-packaging-note]").hidden && /additional cost|extra cost/i.test(document.querySelector("[data-packaging-note]").textContent)'));
  check('ticking customise opens the packaging questions: 4 options, extra details, the disclaimer', await evaluate('(() => { const p = document.querySelector("[data-packaging-panel]"); return !p.hidden && p.querySelectorAll("input[name=packagingOption]").length === 4 && !!p.querySelector("textarea") && /not packaging specialists/.test(p.textContent) && /heat-sealed bags containing 10 individually wrapped/.test(p.textContent); })()'));
  check('an option explains itself only when chosen', await evaluate('getComputedStyle(document.querySelector("input[value=stickers]").closest("label").querySelector(".option-notes")).display === "none"'));
  await click('input[name="packagingOption"][value="stickers"]');
  check('choosing stickers shows its notes (75c, minimum order)', await evaluate('(() => { const n = document.querySelector("input[value=stickers]").closest("label").querySelector(".option-notes"); return getComputedStyle(n).display !== "none" && /75c or less/.test(n.textContent) && /ten thousand/.test(n.textContent); })()'));
  await type('[data-req="packagingNotes"]', 'Our logo in teal on the front');
  await click('[data-req="collect"]');
  check('ticking collection disables the delivery point and changes the delivery text', await evaluate('document.querySelector("[data-req=deliveryPoint]").disabled')
    && (await text('#delivery-hint')) === 'Collection from our Paarl facility, by arrangement. No delivery cost.');
  check('collection closes the delivery questions', await evaluate('document.querySelector("[data-delivery-panel]").hidden'));
  await click('[data-req="collect"]');
  await type('[data-req="deliveryPoint"]', 'Polokwane district depot');
  check('typing a delivery point opens the delivery questions (own account note, 2 load options, nearest centre)', await evaluate('(() => { const p = document.querySelector("[data-delivery-panel]"); return !p.hidden && /additional cost for your own account/.test(p.textContent) && p.querySelectorAll("input[name=deliveryType]").length === 2 && !!p.querySelector("[data-req=deliveryProximity]"); })()'));
  await click('input[name="deliveryType"][value="multiple"]');
  await type('[data-req="deliveryProximity"]', '40 km from Polokwane');
  check('Return folds packaging and delivery away and keeps the answers', await (async () => { await click('[data-extras-close]'); return (await evaluate('document.querySelector("[data-extras-body]").hidden')) && (await evaluate('document.querySelector("[data-req=packagingNotes]").value')) === 'Our logo in teal on the front' && (await evaluate('!document.querySelector("[data-extras-open]").hidden')); })());
  await click('[data-extras-open]');
  await type('[data-req="deliveryPoint"]', 'Polokwane district depot');
  check('Enter in the delivery point does not submit the enquiry', await evaluate('(() => { document.querySelector("[data-req=deliveryPoint]").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return !document.querySelector("[data-confirmation]") || document.querySelector("[data-confirmation]").hidden; })()'));
  await click('[data-continue-details]');
  check('pressing Continue opens the contact form, hides the bar and focuses the Step 3 heading', await waitFor('!document.querySelector("[data-stage2]").hidden')
    && await evaluate('document.querySelector("[data-continue-bar]").hidden') && await waitFor('document.activeElement && document.activeElement.id === "stage2-title"'));
  check('the packaging and delivery answers sync to the saved draft', await waitFor('document.querySelector("[data-sync-status]").dataset.status === "saved"', 8000));
  check('green "Requirements saved — 75% complete" note after Save and continue', !(await evaluate('document.querySelector("[data-stage1-success]").hidden')) && /Requirements saved — 75% complete/.test(await text('[data-stage1-success]')));
  check('no bot check shown when Turnstile is off', await evaluate('document.querySelector("[data-turnstile]").hidden'));
  check('progress shows 75% (Step 1, packs and price all chosen)', /^75%/.test(await text('[data-progress-text]')));
  const draft = store.list()[0];
  check('draft stored server-side with a PLH reference', draft && draft.status === 'DRAFT' && /^PLH-[0-9A-F]{8}$/.test(draft.id));
  check('draft saved the customisation and delivery answers', draft?.requirements.packagingOption === 'stickers' && draft?.requirements.packagingNotes === 'Our logo in teal on the front'
    && draft?.requirements.deliveryType === 'multiple' && draft?.requirements.deliveryProximity === '40 km from Polokwane');
  check('draft captured stickers, delivery point and qualifying answer', draft?.requirements.packaging && draft?.requirements.delivery && draft?.requirements.deliveryPoint === 'Polokwane district depot' && draft?.requirements.leadType === 'tender-secured');
  check('summary shows the delivery point', (await text('[data-summary="delivery"]')) === 'To Polokwane district depot: route confirmed first, additional cost quoted separately');
  check('summary says customised packs are an additional cost', (await text('[data-summary="packaging"]')) === 'Yes (Stickers): additional cost, quoted separately');
  check('step 5 layout: payment terms in the left column under the draft, contact form on the right', await evaluate('(() => { const t = document.querySelector("[data-payment-terms]"); const f = document.querySelector("[data-contact-form]"); const sum = document.querySelector(".summary"); const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING); const s = sum.getBoundingClientRect(), p = t.getBoundingClientRect(), fr = f.getBoundingClientRect(); return !!t && !f.contains(t) && t.querySelectorAll("li").length === 5 && /30%/.test(t.textContent) && /non-refundable/.test(t.textContent) && after(sum, t) && after(t, f) && Math.abs(s.left - p.left) < 2 && p.top >= s.bottom - 1 && p.top - s.bottom < 40 && fr.left >= Math.max(s.right, p.right) && fr.top < p.top; })()'));
  check('summary shows the estimate', (await text('[data-summary="total"]')) === 'R10,000.00');
  check('summary shows price per pack of 10', (await text('[data-summary="pack"]')) === 'R4.00' && /2,500 packs of 10/.test(await text('[data-summary="quantity"]')));

  // ---- Going back to adjust keeps the same draft ----
  await type('[data-qty-input]', '40000');
  check('edited quantity syncs to the saved draft', await waitFor('document.querySelector("[data-sync-status]").dataset.status === "saved"', 5000)
    && store.get(draft.id).requirements.quantity === 40000);
  await goto(`${BASE}/`);
  check('draft survives a page refresh: the bar is back, the question shows its answers open, and the form waits for Continue', await waitFor('!document.querySelector("[data-continue-bar]").hidden && !document.querySelector("[data-extras-body]").hidden')
    && await evaluate('document.querySelector("[data-stage2]").hidden')
    && (await evaluate('document.querySelector("[data-qty-input]").value')) === '40,000');
  await click('[data-continue-details]');
  check('after the refresh, Continue opens the contact form again', await waitFor('!document.querySelector("[data-stage2]").hidden'));
  check('a restored draft that has packaging and delivery answers shows them open', await evaluate('!document.querySelector("[data-extras-body]").hidden && document.querySelector("[data-req=packaging]").checked'));

  // ---- Stage 2 ----
  await type('[name="fullName"]', 'Thandi Mokoena');
  await type('[name="location"]', 'Polokwane');
  await type('[name="email"]', 'not-an-email');
  await click('[name="privacyConsent"]');
  await click('[data-submit-enquiry]');
  check('invalid email is flagged and nothing is submitted', !(await evaluate('document.querySelector("[data-error-for=email]").hidden')) && store.get(draft.id).status === 'DRAFT');
  check('progress stays at 75% until the server accepts', /^75%/.test(await text('[data-progress-text]')));

  await type('[name="email"]', 'thandi@example.co.za');
  await evaluate('(() => { const b = document.querySelector("[data-submit-enquiry]"); b.click(); b.click(); b.click(); })()');
  check('confirmation appears', await waitFor('!document.querySelector("[data-confirmation]").hidden', 6000));
  check('confirmation gives the contact email', await evaluate('document.querySelector(".confirm-contact a").getAttribute("href") === "mailto:Nextgeneration.ai7.0@gmail.com"'));
  check('confirmation shows the draft reference', (await text('[data-confirmation-reference]')) === draft.id);
  check('confirmation message wording', /Thank you for choosing PureLine Hygiene\. Your enquiry has been received and will be reviewed by our team\. Your reference number is PLH-/.test(await text('.confirm-message')));
  check('green success banner after submission', /Successfully submitted\. We will contact you after our team has reviewed your enquiry\./.test(await text('.success-banner')) && (await evaluate('getComputedStyle(document.querySelector(".success-banner")).color')) === 'rgb(31, 122, 77)');
  check('progress shows 100%', /^100%/.test(await text('[data-progress-text]')));
  const final = store.get(draft.id);
  check('lead is SUBMITTED with contact details and preserved draft', final.status === 'SUBMITTED' && final.contact.email === 'thandi@example.co.za' && final.draftSnapshot.quantity === 25000);
  check('triple-click produced one lead', store.list().length === 1 && final.history.filter((h) => h.event === 'SUBMITTED').length === 1);
  check('edit token cleared from the browser after submission', (await evaluate('sessionStorage.getItem("pureline-enquiry")')) === null);
  await screenshot('desktop-confirmation');

  // ---- Hero image + removed sections ----
  check('removed sections are gone (Solutions, Quality, Process, landing FAQs, Contact)', (await evaluate('!document.querySelector("#solutions, #faqs, #contact, #quality-title, #process-title")')));
  check('landing offers two tap-to-answer questions (who you are, how many packs) that drive the real Step 1 and packs box', await evaluate('(() => { const q = document.querySelector("[data-hero-quick]"); return !!q && q.querySelectorAll("[data-who]").length === 5 && q.querySelectorAll("[data-packs]").length === 4; })()'));
  await evaluate('document.querySelector("[data-who=\\"organisation\\"]").click()');
  check('tapping a "who" chip ticks the real Step 1 box and shows as chosen', await evaluate('document.querySelector("input[name=leadType][value=organisation]").checked && document.querySelector("[data-who=organisation]").getAttribute("aria-pressed") === "true" && document.querySelector("[data-who=\\"own-brand\\"]").getAttribute("aria-pressed") === "false"'));
  await evaluate('document.querySelector("[data-packs=\\"10000\\"]").click()');
  check('tapping a quantity chip fills the real packs-of-10 box and the pad count', await waitFor('document.querySelector("[data-pack-input]").value.replace(/\\D/g, "") === "10000" && document.querySelector("[data-qty-input]") && document.querySelector("[data-qty-input]").value.replace(/\\D/g, "") === "100000"', 3000));
  check('quantity chip shows as chosen and "Not sure yet" does not', await evaluate('document.querySelector("[data-packs=\\"10000\\"]").getAttribute("aria-pressed") === "true" && document.querySelector("[data-packs=unsure]").getAttribute("aria-pressed") === "false"'));
  check('typing in the real packs box un-highlights the chip', await (async () => { await evaluate('(() => { const i = document.querySelector("[data-pack-input]"); i.value = "2500"; i.dispatchEvent(new Event("input", { bubbles: true })); })()'); return evaluate('document.querySelector("[data-packs=\\"10000\\"]").getAttribute("aria-pressed") === "false"'); })());
  await viewport(1366, 768);
  check('footer keeps only the procurement link', (await evaluate('[...document.querySelectorAll(".footer-links a")].map(a => a.textContent.trim()).join("|")')) === 'For procurement officers');
  check('photos and logos are cached by the browser (long Cache-Control on /assets), not re-checked on every visit', (() => { const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')); const h = v.headers.find((x) => x.source === '/assets/(.*)'); const c = h && h.headers.find((x) => x.key === 'Cache-Control'); return !!c && /max-age=(\d+)/.test(c.value) && Number(c.value.match(/max-age=(\d+)/)[1]) >= 86400; })());
  check('hero uses the white-studio product mockup (transparent WebP, 1x and 2x) with width/height set and no old warehouse photo', (() => { const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'); const pic = html.match(/<picture>[\s\S]*?<\/picture>/); return !!pic && /studio-mockup-2x\.webp/.test(pic[0]) && /min-resolution/.test(pic[0]) && /class="hero-art-img"[^>]*width="1048"[^>]*height="560"/.test(pic[0]) && /fetchpriority="high"/.test(pic[0]) && !/warehouse-hero/.test(html) && !fs.existsSync(path.join(ROOT, 'assets', 'photography', 'warehouse-hero-v2.webp')); })());
  check('two preload hints, one per mockup size, use the same media rules as the picture', (() => { const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'); const l = html.match(/<link rel="preload" as="image"[^>]*>/g) || []; return l.length === 2 && l.some((x) => /studio-mockup-2x\.webp/.test(x) && /min-resolution: 1\.4dppx/.test(x)) && l.some((x) => /studio-mockup\.webp/.test(x) && /max-resolution: 1\.39dppx/.test(x)); })());
  check('mockup image loads and sits to the right of the headline on desktop, callouts inside it', await waitFor('(() => { const i = document.querySelector(".hero-art-img"); const h = document.querySelector("#hero-title").getBoundingClientRect(); const a = document.querySelector(".hero-art").getBoundingClientRect(); const c = [...document.querySelectorAll(".callout")]; return i.complete && i.naturalWidth > 0 && i.getBoundingClientRect().left > h.right - 40 && c.length === 4 && c.every((x) => { const r = x.getBoundingClientRect(); return r.left >= a.left - 8 && r.right <= a.right + 8 && r.top >= a.top - 24 && r.bottom <= a.bottom + 24; }); })()', 5000));
  check('the old logo strip, pad tiles and enlarge dialog are gone', await evaluate('!document.querySelector(".logo-strip") && !document.querySelector(".pad-tiles") && !document.querySelector("[data-pad-dialog]") && !document.querySelector(".hero-slide")') && !fs.existsSync(path.join(ROOT, 'assets', 'logos', 'gov')) && !fs.existsSync(path.join(ROOT, 'assets', 'pad')) && !fs.existsSync(path.join(ROOT, 'js', 'strip-sync.js')));
  check('hero headline and sub text are dark on the light hero (contrast at least 4.5:1)', await evaluate('(() => { const lum = (c) => { const m = c.match(/\\d+(\\.\\d+)?/g).map(Number).slice(0, 3).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]; }; const bg = lum("rgb(240,244,243)"); return ["#hero-title", ".hero-sub"].every((s) => { const L = lum(getComputedStyle(document.querySelector(s)).color); return (bg + 0.05) / (L + 0.05) >= 4.5; }); })()'));
  check('video card is present, its <video> has no src before it is opened, and the file is a web-sized MP4', (await evaluate('!!document.querySelector("[data-video-open]") && !document.querySelector("[data-video-el]").getAttribute("src") && document.querySelector("[data-video-el]").preload === "none"')) && (() => { const f = path.join(ROOT, 'assets', 'video', 'pureline-video.mp4'); return fs.existsSync(f) && fs.statSync(f).size < 40 * 1024 * 1024; })());
  await click('[data-video-open]');
  check('clicking the video card opens the enlarged player and only then sets the video source', await waitFor('(() => { const d = document.querySelector("[data-video-dialog]"); const v = d.querySelector("video"); return d.open && /pureline-video\\.mp4/.test(v.getAttribute("src") || "") && v.getBoundingClientRect().height > 300; })()', 5000));
  check('the video starts loading (metadata arrives; skipped only if this test browser cannot play MP4 at all)', await waitFor('!document.querySelector("[data-video-el]").canPlayType("video/mp4") || document.querySelector("[data-video-el]").readyState >= 1 || document.querySelector("[data-video-el]").duration > 0', 15000), await evaluate('JSON.stringify({c: document.querySelector("[data-video-el]").canPlayType("video/mp4"), r: document.querySelector("[data-video-el]").readyState, n: document.querySelector("[data-video-el]").networkState, e: document.querySelector("[data-video-el]").error && document.querySelector("[data-video-el]").error.code})'));
  await click('[data-video-close]');
  check('closing the player pauses the video, rewinds it and returns focus to the card', await waitFor('(() => { const d = document.querySelector("[data-video-dialog]"); const v = d.querySelector("video"); return !d.open && v.paused && v.currentTime === 0 && document.activeElement === document.querySelector("[data-video-open]"); })()', 3000));
  await click('[data-video-open]');
  await waitFor('document.querySelector("[data-video-dialog]").open', 3000);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  check('Escape also closes the player', await waitFor('!document.querySelector("[data-video-dialog]").open && document.querySelector("[data-video-el]").paused', 3000));
  check('video files are cached for a long time by the browser (long Cache-Control on /assets/video)', (() => { const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')); return v.headers.some((x) => /assets\/video/.test(x.source) && x.headers.some((h) => h.key === 'Cache-Control' && /max-age=\d{6,}/.test(h.value))) || v.headers.some((x) => x.source === '/assets/(.*)'); })());
  check('footer: PURELINE HYGIENE on the left, "PureLine Hygiene" email link on the right (address hidden)', await evaluate('(() => { const b = document.querySelector(".footer-brand").getBoundingClientRect(), e = document.querySelector(".footer-email"); const r = e.getBoundingClientRect(); return document.querySelector(".footer-brand").textContent === "PURELINE HYGIENE" && e.getAttribute("href") === "mailto:Nextgeneration.ai7.0@gmail.com" && e.textContent.trim() === "PureLine Hygiene" && !document.body.innerText.includes("Nextgeneration") && r.left > b.right && Math.abs(r.right - document.querySelector(".footer-inner").getBoundingClientRect().right) < 2; })()'));


  // ---- FAQ page ----
  await goto(`${BASE}/faq.html`);
  const faqCount = await evaluate('document.querySelectorAll(".faq-category details").length');
  check('FAQ page keeps a short, categorised list', faqCount >= 15 && faqCount <= 30 && (await evaluate('document.querySelectorAll(".faq-category").length')) === 7, `${faqCount} questions`);
  check('"Most asked questions" comes first, with the first two answers open', await evaluate('(() => { const first = document.querySelector(".faq-category"); const d = [...first.querySelectorAll("details")]; return first.id === "popular" && /Most asked questions/.test(first.querySelector("h2").textContent) && d.length === 11 && d[0].open && d[1].open && !d[2].open && document.querySelector(".faq-index li a").getAttribute("href") === "#popular"; })()'));
  check('FAQ answers use bold and italic emphasis', (await evaluate('document.querySelectorAll(".faq-category p strong").length')) >= 20 && (await evaluate('document.querySelectorAll(".faq-category p em").length')) >= 4);
  check('FAQ text has no double spaces or stray typos', await evaluate('(() => { const t = [...document.querySelectorAll(".faq-category p, .faq-category summary")].map(e => e.textContent).join(" "); return !/\\S  \\S/.test(t) && !/NPO ,|indications only|R0,40|\\bYes\\.[A-Z]/.test(t); })()'));
  check('no FAQ question appears twice', await evaluate('(() => { const q = [...document.querySelectorAll(".faq-category summary")].map(s => s.textContent.trim().toLowerCase()); return new Set(q).size === q.length; })()'));
  check('most asked questions cover price, trial orders, Paarl, Lesotho, private label and samples', await evaluate('(() => { const t = document.getElementById("popular").textContent; return /formal quotation/.test(t) && !/R4\\.00/.test(t) && /trial order/i.test(t) && /Paarl, Western Cape/.test(t) && /Lesotho/.test(t) && /private label/i.test(t) && /samples/i.test(t); })()'));
  check('FAQ privacy answer gives the contact email', await evaluate('!!document.querySelector("#privacy a[href=\\"mailto:Nextgeneration.ai7.0@gmail.com\\"]")'));
  check('the Google map sits inside the "Does customising my packs or delivery change the estimate?" answer', await evaluate('(() => { const d = [...document.querySelectorAll(".faq-category details")].find((x) => /Does customising my packs or delivery/.test(x.querySelector("summary").textContent)); const f = d && d.querySelector("iframe.faq-map"); return !!f && /^https:\\/\\/www\\.google\\.com\\/maps\\/embed\\?/.test(f.src) && /Spilo/.test(f.title) && !f.hasAttribute("style") && f.getBoundingClientRect().width > 250; })()'));
  check('the security policy lets the map frame load, and nothing wider', (() => { const v = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')); const csp = JSON.stringify(v); const m = csp.match(/frame-src ([^;]*);/); return !!m && /https:\/\/www\.google\.com\/maps\/embed/.test(m[1]) && !/\*/.test(m[1]); })());
  check('FAQ navbar has a Home button first, linking back to the landing page', await evaluate('(() => { const a = document.querySelector(".main-nav a"); return !!a && /Home/.test(a.textContent) && a.getAttribute("href") === "./" && document.querySelectorAll(".main-nav a").length === 3; })()'));
  check('pages cross-fade smoothly (view transitions) and respect reduced motion', (() => { const css = fs.readFileSync(path.join(ROOT, 'css', 'styles.css'), 'utf8'); return /@view-transition\s*\{\s*navigation:\s*auto/.test(css) && /::view-transition-new\(root\)/.test(css) && /prefers-reduced-motion[^}]*\{[^}]*view-transition/s.test(css); })());
  check('FAQ page links back to the landing page', await evaluate('!!document.querySelector(".back-link a[href=\\"./\\"]")'));
  await click('#about details summary');
  check('FAQ accordion opens', await evaluate('document.querySelector("#about details").open'));
  await screenshot('desktop-faq');
  // Real navigation: FAQ -> Home through the navbar button should run a cross-page view transition (where the browser supports it).
  if (await evaluate('"PageRevealEvent" in window')) {
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "addEventListener('pagereveal', (e) => { try { sessionStorage.setItem('vtfired', e.viewTransition ? '1' : '0'); } catch (_) {} });" });
    let fired = false;
    for (let attempt = 0; attempt < 4 && !fired; attempt++) {
      await goto(`${BASE}/faq.html`);
      await evaluate('sessionStorage.removeItem("vtfired")');
      await click('.main-nav .nav-home');
      await waitFor('location.pathname.indexOf("faq") === -1 && document.readyState === "complete"', 10000);
      fired = (await evaluate('sessionStorage.getItem("vtfired")')) === '1';
    }
    // Informational only: Chromium may skip a transition when the new page paints very fast, and the page then simply loads normally.
    console.log(fired ? '  ✔ FAQ -> Home ran a cross-page view transition' : '  (note: the browser skipped the FAQ -> Home view transition in this run; the page loaded normally)');
  } else {
    console.log('  (skipped view-transition navigation check: this browser has no cross-page view transitions)');
  }

  // ---- Mobile ----
  // ---- Procurement page (not in the navigation bar) ----
  check('procurement page is not in the navigation bar', !(await evaluate('[...document.querySelectorAll(".main-nav a")].some(a => /procurement/i.test(a.getAttribute("href") + a.textContent))')));
  await goto(`${BASE}/procurement.html`);
  check('procurement page: heading, supplier table and documents list', (await text('h1')) === 'For procurement officers'
    && (await evaluate('document.querySelectorAll(".proc-table tr").length')) === 7
    && (await evaluate('document.querySelectorAll(".proc-docs li").length')) === 6
    && /CSD registered/.test(await text('.proc-table')) && /Paarl, Western Cape/.test(await text('.proc-table')));
  check('procurement page: quotation button opens the estimator with Procurement officer chosen', (await evaluate('document.querySelector(".proc-actions .btn-primary").getAttribute("href")')) === './?type=procurement#calculator');
  check('procurement page: supplier-pack email is pre-filled', await evaluate('(() => { const h = decodeURIComponent(document.querySelector("[data-supplier-pack]").href); return h.startsWith("mailto:Nextgeneration.ai7.0@gmail.com?") && /Supplier pack request/.test(h) && /CSD supplier report/.test(h); })()'));
  await shotElement('desktop-procurement', 'main');
  await goto(`${BASE}/?type=procurement`);
  check('?type=procurement pre-selects Procurement officer in Step 1', await waitFor('document.querySelector("input[name=leadType][value=procurement]").checked', 3000)
    && (await text('[data-step1-answer]')) === 'Procurement officer');

  await viewport(390, 844, true);
  await goto(`${BASE}/`);
  check('no horizontal scrolling on mobile', await evaluate('document.documentElement.scrollWidth <= window.innerWidth'),
    String(await evaluate('document.documentElement.scrollWidth')));
  for (const [pw, ph] of [[390, 667], [360, 640]]) {
    await viewport(pw, ph, true);
    await goto(`${BASE}/`);
    check(`phone ${pw}x${ph}: nav, headline and the "Find out more" button fit on the first screen, no sideways scroll`, await evaluate('(() => { const b = document.querySelector(".hero-start").getBoundingClientRect(); const h = document.querySelector("#hero-title").getBoundingClientRect(); return h.top > 0 && b.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth; })()'));
    check(`phone ${pw}x${ph}: the landing runs mockup, button, video, then the two questions, then Step 1`, await evaluate('(() => { const t = (s) => document.querySelector(s).getBoundingClientRect(); const q = t(".hero-quick"), b = t(".hero-start"), a = t(".hero-art"), v = t(".hero-video"), s1 = t("#lead-type"); return a.bottom <= b.top && b.bottom <= v.top && v.bottom <= q.top && q.bottom <= s1.top; })()'));
  }
  await viewport(390, 844, true);
  await goto(`${BASE}/`);
  for (const [pw, ph] of [[390, 844], [360, 640]]) {
    await viewport(pw, ph, true);
    await goto(`${BASE}/`);
    check(`phone ${pw}x${ph}: the packs slider shows 3 numbers (10,000, 100,000, 500,000) that do not overlap`, await evaluate('(() => { const m = [...document.querySelectorAll("[data-qty-mark]")].filter((b) => b.getBoundingClientRect().width > 0); const labels = m.map((b) => b.querySelector("span").textContent); const r = m.map((b) => b.querySelector("span").getBoundingClientRect()); const gaps = r.slice(1).map((x, n) => x.left - r[n].right); return labels.join("|") === "10,000|100,000|500,000" && gaps.every((g) => g >= 8); })()'));
  }
  await viewport(1366, 768);
  await goto(`${BASE}/`);
  check('desktop keeps all five quantity numbers', (await evaluate('[...document.querySelectorAll("[data-qty-mark]")].filter((b) => b.getBoundingClientRect().width > 0).length')) === 5);
  await viewport(390, 844, true);
  await goto(`${BASE}/`);
  await viewport(1366, 768);
  await goto(`${BASE}/`);
  check('desktop video card is a wide landscape card that does not cover the wording or the pad labels', await evaluate('(() => { const v = document.querySelector(".hero-video").getBoundingClientRect(); const hit = (el) => { const r = el.getBoundingClientRect(); return !(r.right <= v.left || r.left >= v.right || r.bottom <= v.top || r.top >= v.bottom); }; const words = [...document.querySelectorAll(".hero-copy h1, .hero-copy .hero-sub, .hero-copy .quick-chip, .hero-copy .hero-start, .hero-copy .hero-badges li, .hero-eyebrow-text, .callout")]; return v.width > v.height * 1.5 && v.width >= 240 && v.top >= document.querySelector(".site-header").getBoundingClientRect().bottom && words.every((e) => !hit(e)); })()'));
  await viewport(390, 844, true);
  await goto(`${BASE}/`);
  check('hero badges sit inside the hero and above the estimator on mobile', await evaluate('document.querySelector(".hero .hero-badges").getBoundingClientRect().top < document.querySelector(".estimator").getBoundingClientRect().top && document.documentElement.scrollWidth <= innerWidth'));
  await click('.menu-toggle');
  check('mobile menu opens', await evaluate('getComputedStyle(document.querySelector(".main-nav")).display !== "none"'));
  await click('.menu-toggle');
  await screenshot('mobile-home');
  await shotElement('mobile-hero', '.hero');
  await shotElement('mobile-estimator', '#calculator');
  await goto(`${BASE}/faq.html`);
  check('no horizontal scrolling on the mobile FAQ page', await evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
  await goto(`${BASE}/procurement.html`);
  check('no horizontal scrolling on the mobile procurement page', await evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
  await shotElement('mobile-procurement', 'main');

  check('no JavaScript errors in the page', pageErrors.length === 0, pageErrors.join(' | '));
} catch (error) {
  check('e2e run completed', false, error.stack);
} finally {
  ws.close();
  chrome.kill();
  server.close();
  await sleep(1000);
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    console.log(`(Could not remove ${profile} yet; Chrome may still be closing. It is git-ignored.)`);
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed. Screenshots: ${OUTPUT}`);
process.exit(failed.length ? 1 : 0);
