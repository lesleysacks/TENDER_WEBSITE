// Browser test of the artwork upload against the local Apps Script stand-in.
// Run: node tests/e2e/artwork-upload.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { startStandin } = require('../support/apps-script-standin.js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.json': 'application/json' };
const standin = await startStandin(0);
const site = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/js/site-config.js') {
    const src = fs.readFileSync(path.join(ROOT, url), 'utf8').replace(/leadsEndpoint:\s*'[^']*'/, `leadsEndpoint: '${standin.url}'`);
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(src);
    return;
  }
  const file = path.join(ROOT, url === '/' ? 'index.html' : url);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file));
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${site.address().port}/`;

let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`); if (!ok) failed += 1; };

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(base);
await page.locator('input[name=leadType][value=tender-secured]').check({ force: true });
await page.locator('[data-pack-input]').fill('500');
await page.locator('[data-pack-price-input]').fill('4.00');
check('the upload box is not on the page until the last page', await page.locator('[data-artwork]').isHidden());
await page.locator('[data-save-draft]').click();
await page.locator('[data-extras-open]').waitFor({ state: 'visible', timeout: 15000 });
check('after saving, the friendly packaging and delivery question shows before Continue, with the sections folded away', await page.locator('[data-extras-body]').isHidden() && /included in your estimate/i.test(await page.locator('#extras-title').innerText()) && await page.locator('[data-extras-skip]').isVisible() && await page.locator('[data-stage2]').isHidden());
await page.locator('[data-extras-open]').click();
await page.locator('[data-req=packaging]').check({ force: true });
await page.locator('[data-artwork]').waitFor({ state: 'visible', timeout: 5000 });
check('ticking customise opens the packaging questions with the upload box', await page.locator('[data-packaging-panel]').isVisible() && await page.locator('[data-artwork]').isVisible());

const input = page.locator('[data-artwork-input]');
await input.setInputFiles({ name: 'run.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') });
check('a wrong type is refused in the browser', /Not a supported type/.test(await page.locator('[data-artwork-list]').innerText()));
await input.setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: PNG });
await page.locator('.artwork-item.is-saved').waitFor({ timeout: 15000 });
check('the logo uploads as soon as it is chosen and shows saved', /logo\.png.*Saved/.test(await page.locator('.artwork-item.is-saved').innerText()));

await page.waitForFunction(() => document.querySelector('[data-sync-status]').dataset.status === 'saved', null, { timeout: 15000 });
await page.reload();
await page.locator('[data-extras-body]').waitFor({ state: 'visible', timeout: 10000 });
await page.locator('[data-continue-details]').click();
await page.locator('[data-stage2]:not([hidden])').waitFor({ timeout: 10000 });
check('after a refresh the packaging section is open with the saved file list', await page.locator('[data-extras-body]').isVisible()
  && await page.locator('[data-req=packaging]').isChecked() && (await page.locator('.artwork-item.is-saved').count()) === 1);

await page.locator('[name=fullName]').fill('Test Person');
await page.locator('[name=location]').fill('Paarl');
await page.locator('[name=email]').fill('test@example.com');
await page.locator('[name=privacyConsent]').check({ force: true });
await page.locator('[data-submit-enquiry]').click();
await page.locator('[data-confirmation]:not([hidden])').waitFor({ timeout: 20000 });
check('confirmation says 1 artwork file was received', /We received 1 artwork file\./.test(await page.locator('[data-confirmation-artwork]').innerText()));
check('no page errors', errors.length === 0, errors.join('; '));

// Skipping packaging and delivery: Step 2 done -> Save and continue straight to the contact form.
const skip = await browser.newPage({ viewport: { width: 1280, height: 900 } });
skip.on('pageerror', (e) => errors.push(String(e)));
await skip.goto(base);
check('before Step 2 is done there is no Save and continue yet', await skip.locator('[data-step2-gate]').isHidden());
await skip.locator('input[name=leadType][value=organisation]').check({ force: true });
await skip.locator('[data-pack-input]').fill('500');
await skip.locator('[data-pack-price-input]').fill('4.00');
await skip.locator('[data-save-draft]').waitFor({ state: 'visible', timeout: 5000 });
check('Step 2 done shows only Save and continue (no packaging or delivery here)', await skip.locator('[data-save-draft]').isVisible() && (await skip.locator('[data-step2-more-open]').count()) === 0);
await skip.locator('[data-save-draft]').click();
await skip.locator('[data-extras-skip]').click();
await skip.locator('[data-stage2]:not([hidden])').waitFor({ timeout: 10000 });
check('skipping packaging and delivery: the enquiry submits from the last page without opening them', await skip.locator('[data-extras-body]').isHidden() && await skip.locator('[data-stage2]').isVisible());
await skip.locator('[name=fullName]').fill('Skip Person');
await skip.locator('[name=location]').fill('Paarl');
await skip.locator('[name=email]').fill('skip@example.com');
await skip.locator('[name=privacyConsent]').check({ force: true });
await skip.locator('[data-submit-enquiry]').click();
await skip.locator('[data-confirmation]:not([hidden])').waitFor({ timeout: 20000 });
check('the skipped enquiry is submitted', await skip.locator('[data-confirmation]').isVisible());
await skip.close();
check('no page errors (skip path too)', errors.length === 0, errors.join('; '));

await browser.close(); site.close(); standin.server.close();
process.exit(failed ? 1 : 0);
