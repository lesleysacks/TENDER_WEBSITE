'use strict';

/*
 * Tests for the Google Apps Script backend (dist/apps-script/Code.gs), run in Node against
 * in-memory stand-ins for Sheets, Drive, Docs, Gmail and the other Google services.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadAppsScript } = require('./support/gas-fakes');
const M = require('../shared/lead-messages');

const REQUIREMENTS = { quantity: 12000, targetUnitPriceCents: 40, packaging: true, delivery: true, deliveryPoint: 'Polokwane depot', leadType: 'tender-secured' };
const CONTACT = { fullName: 'Thandi Mokoena', company: 'Thandi Supplies', location: 'Polokwane', email: 'thandi@example.co.za', phone: '+27 82 123 4567', privacyConsent: true, whatsappConsent: true };

function ready(options) {
  const t = loadAppsScript({ ownerEmail: 'admin@example.com', ...options });
  t.gas.setup();
  t.leads = t.spreadsheet.getSheetByName('Leads');
  // These lifecycle tests act like a person who took their time (tests/security.test.js covers the timing checks).
  t.gas.LIMITS.minMsDraftToSubmit = 0;
  const post = t.post;
  t.post = (body) => post(body && typeof body === 'object' && body.action === 'create' && body.elapsedMs === undefined ? { ...body, elapsedMs: 20000 } : body);
  return t;
}

test('the committed Code.gs matches the sources (run npm run build:apps-script after changes)', () => {
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-apps-script.js'), '--check'], { stdio: 'pipe' });
});

test('setup builds the tabs, the Leads columns, settings, templates and the daily clean-up', () => {
  const t = ready();
  assert.deepEqual(t.spreadsheet.getSheets().map((s) => s.getName()), ['Dashboard', 'Leads', 'Settings', 'How to use', 'Chart data']);
  assert.deepEqual(t.leads.raw[0].slice(0, M.REGISTER_COLUMNS.length), M.REGISTER_COLUMNS);
  assert.equal(t.spreadsheet.getSheetByName('Settings').rowObject(2).Setting, 'Notification email');
  assert.equal(t.spreadsheet.getSheetByName('Settings').cell(2, 2), 'admin@example.com', 'notifications go to the account that runs setup');
  for (const key of ['FOLDER_ID', 'QUOTES_FOLDER_ID', 'QUOTE_TEMPLATE_ID', 'EMAIL_TEMPLATES_ID', 'START_HERE_ID']) assert.ok(t.properties.get(key), key);
  const template = t.docs.get(t.properties.get('QUOTE_TEMPLATE_ID'));
  assert.match(template.text(), /\{\{Quantity \(pads\)\}\}/);
  assert.deepEqual(t.triggers, ['purgeDrafts']);
  const dashboard = t.spreadsheet.getSheetByName('Dashboard');
  assert.match(String(dashboard.cell(5, 1)), /^=HYPERLINK\(/);
  assert.match(String(dashboard.cell(5, 4)), /COUNTIF\('Leads'!B:B,"Submitted"\)/);

  // Dashboard charts read live formulas on the Chart data tab
  const data = t.spreadsheet.getSheetByName('Chart data');
  assert.equal(data.cell(3, 1), 'Status');
  assert.equal(data.cell(4, 1), 'Submitted');
  assert.equal(data.cell(4, 2), "=COUNTIF('Leads'!B:B,A4)");
  assert.equal(data.cell(3, 7), 'Month');
  assert.match(String(data.cell(4, 9)), /^=SUMIFS\('Leads'!L:L,'Leads'!C:C,">="&G4/);
  assert.equal(data.cell(5, 16), 'Plain white packs');
  assert.equal(dashboard.getCharts().length, 6);
  assert.deepEqual(dashboard.getCharts().map((c) => c.ranges.map((r) => `${r.row},${r.col},${r.rows},${r.cols}`).join(' ')),
    ['3,1,7,2', '3,4,7,2', '3,7,7,1 3,8,7,1', '3,7,7,1 3,9,7,1', '3,13,3,2', '3,16,3,2']);

  // Running setup again keeps data and does not add a second trigger or new documents.
  const ids = [...t.properties.values()].join();
  t.post({ action: 'create', requirements: REQUIREMENTS });
  t.gas.setup();
  assert.equal(t.leads.getLastRow(), 2);
  assert.deepEqual(t.triggers, ['purgeDrafts']);
  assert.equal([...t.properties.values()].join(), ids);
  assert.equal(dashboard.getCharts().length, 6, 'charts are replaced, not duplicated');
});

test('draft → update → submit, with prices recalculated and both emails sent once', () => {
  const t = ready();
  const created = t.post({ action: 'create', requirements: { ...REQUIREMENTS, targetTotalCents: 1 }, idempotencyKey: 'key-00000001' });
  assert.equal(created.status, 200);
  assert.match(created.lead.reference, /^PLH-[0-9A-F]{8}$/);
  assert.equal(created.lead.status, 'DRAFT');
  assert.equal(created.lead.requirements.targetTotalCents, 480000, 'browser totals are ignored');
  assert.equal(t.leads.rowObject(2).Status, 'Draft');
  assert.notEqual(t.leads.rowObject(2)._tokenHash, created.editToken, 'token is stored hashed');

  const again = t.post({ action: 'create', requirements: REQUIREMENTS, idempotencyKey: 'key-00000001' });
  assert.equal(again.lead.reference, created.lead.reference, 'a double click reuses the same draft');
  assert.equal(t.leads.getLastRow(), 2);

  const ref = created.lead.reference;
  const token = created.editToken;
  const updated = t.post({ action: 'update', ref, token, requirements: { ...REQUIREMENTS, quantity: 25005 } });
  assert.equal(updated.lead.requirements.quantity, 25005);
  assert.equal(t.leads.rowObject(2)['Single pads'], 5);
  assert.equal(t.post({ action: 'get', ref, token }).lead.requirements.quantity, 25005);

  const invalid = t.post({ action: 'submit', ref, token, contact: { ...CONTACT, email: 'nope' } });
  assert.equal(invalid.status, 422);
  assert.ok(invalid.errors.email);
  assert.equal(t.sent.length, 0);

  const submitted = t.post({ action: 'submit', ref, token, contact: CONTACT });
  assert.equal(submitted.status, 200);
  assert.equal(submitted.lead.status, 'SUBMITTED');
  assert.equal(submitted.alreadySubmitted, false);
  const row = t.leads.rowObject(2);
  assert.equal(row.Status, 'Submitted');
  assert.equal(row.Name, 'Thandi Mokoena');
  assert.equal(row['WhatsApp OK'], 'Yes');
  assert.equal(row['Delivery point'], 'Polokwane depot');
  assert.equal(row['Customer total'], 10002);
  assert.equal(typeof row.Submitted.toISOString, 'function', 'dates are real dates');

  assert.equal(t.sent.length, 2);
  assert.equal(t.sent[0].to, 'admin@example.com');
  assert.equal(t.sent[0].replyTo, 'thandi@example.co.za');
  assert.match(t.sent[0].body, /WhatsApp follow-up permitted: Yes/);
  assert.equal(t.sent[1].to, 'thandi@example.co.za');
  assert.match(t.sent[1].body, new RegExp(ref));

  const repeat = t.post({ action: 'submit', ref, token, contact: CONTACT });
  assert.equal(repeat.alreadySubmitted, true);
  assert.equal(t.sent.length, 2, 'no second set of emails');
  assert.equal(t.post({ action: 'update', ref, token, requirements: REQUIREMENTS }).status, 409);
});

test('wrong tokens, unknown references and bad requests are refused', () => {
  const t = ready();
  const created = t.post({ action: 'create', requirements: REQUIREMENTS });
  const ref = created.lead.reference;
  assert.equal(t.post({ action: 'get', ref, token: 'wrong' }).status, 404);
  assert.equal(t.post({ action: 'get', ref: 'PLH-00000000', token: created.editToken }).status, 404);
  assert.equal(t.post({ action: 'get', ref: 'nonsense', token: created.editToken }).status, 404);
  assert.equal(t.post({ action: 'get', ref }).status, 404);
  assert.equal(t.post({ action: 'create', requirements: { ...REQUIREMENTS, quantity: 0 } }).status, 422);
  assert.equal(t.post({ action: 'delete' }).status, 400);
  assert.equal(t.post('not json').status, 400);
  assert.equal(t.post('x'.repeat(17 * 1024)).status, 413);
  assert.equal(t.post({ action: 'config' }).turnstileSiteKey, null);
  assert.equal(JSON.parse(t.gas.doGet().getContent()).ok, true);
});

test('spam protection: honeypot and hourly caps', () => {
  const t = ready();
  assert.equal(t.post({ action: 'create', requirements: REQUIREMENTS, website: 'http://spam.example' }).status, 400);
  t.gas.LIMITS.draftsPerHour = 2;
  assert.equal(t.post({ action: 'create', requirements: REQUIREMENTS }).status, 200);
  assert.equal(t.post({ action: 'create', requirements: REQUIREMENTS }).status, 200);
  assert.equal(t.post({ action: 'create', requirements: REQUIREMENTS }).status, 429);
  assert.equal(t.leads.getLastRow(), 3);

  const t2 = ready();
  const draft = t2.post({ action: 'create', requirements: REQUIREMENTS });
  const honeypot = t2.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT, website: 'x' });
  assert.equal(honeypot.status, 400);
  assert.equal(t2.sent.length, 0);
});

test('text that looks like a formula is stored as plain text', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: { ...CONTACT, fullName: '=HYPERLINK("http://evil")' } });
  const nameColumn = M.REGISTER_COLUMNS.indexOf('Name');
  assert.equal(t.leads.raw[1][nameColumn], `'=HYPERLINK("http://evil")`);
});

test('"Other" is saved with the customer description, as plain text', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: { ...REQUIREMENTS, leadType: 'other', leadTypeOther: '=IMPORTXML("http://evil")' } });
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  const col = M.REGISTER_COLUMNS.indexOf('Lead Type');
  assert.equal(t.leads.raw[1][col], 'Other: =IMPORTXML("http://evil")');
  assert.match(t.sent.map((m) => m.body || m.text || '').join('\n'), /Requirement: Other – =IMPORTXML/);
  const missing = t.post({ action: 'create', requirements: { ...REQUIREMENTS, leadType: 'other' } });
  assert.equal(missing.status, 422);
  assert.ok(missing.errors.leadTypeOther);
});

test('staff edits survive: status, notes and quote link are never overwritten', () => {
  const t = ready();
  t.properties.set('SHARED_SECRET', 'shh');
  const lead = {
    id: 'PLH-0000000A', status: 'SUBMITTED', createdAt: '2026-11-20T08:00:00.000Z', submittedAt: '2026-11-20T08:05:00.000Z',
    requirements: { quantity: 100, packs: 10, unitPriceCents: 30, totalCents: 3000, targetUnitPriceCents: 30, targetPackPriceCents: 300, targetTotalCents: 3000, packaging: false, delivery: true, deliveryPoint: '', leadType: 'own-brand' },
    contact: { fullName: 'A Buyer', company: '', location: 'Durban', email: 'buyer@example.co.za', phone: '' },
    consent: { whatsappFollowUp: false },
  };
  // The optional Node server sends signed rows; the script upserts them.
  const send = (row, emails = []) => {
    const payload = JSON.stringify({ event: 'lead.submitted', row, emails });
    const signature = crypto.createHmac('sha256', 'shh').update(payload).digest('hex');
    return t.post({ payload, signature });
  };
  assert.equal(send(M.toLeadRegisterRow(lead)).status, 200);
  assert.equal(t.leads.rowObject(2).Status, 'Submitted');
  t.leads.getRange(2, M.REGISTER_COLUMNS.indexOf('Status') + 1).setValue('Under Review');
  t.leads.getRange(2, M.REGISTER_COLUMNS.indexOf('Staff notes') + 1).setValue('Called on Monday');
  send(M.toLeadRegisterRow(lead));
  assert.equal(t.leads.rowObject(2).Status, 'Under Review');
  assert.equal(t.leads.rowObject(2)['Staff notes'], 'Called on Monday');
  assert.equal(t.leads.getLastRow(), 2);
  assert.equal(t.post({ payload: '{}', signature: 'bad' }).status, 403);
});

test('expired drafts are purged; submitted enquiries are kept', () => {
  const t = ready();
  const old = t.post({ action: 'create', requirements: REQUIREMENTS });
  const kept = t.post({ action: 'create', requirements: REQUIREMENTS });
  t.post({ action: 'submit', ref: kept.lead.reference, token: kept.editToken, contact: CONTACT });
  const updatedColumn = M.REGISTER_COLUMNS.length + 2; // _updatedAt
  const createdColumn = M.REGISTER_COLUMNS.indexOf('Created') + 1;
  const longAgo = new Date(Date.now() - 31 * 864e5);
  t.leads.getRange(2, updatedColumn).setValue(longAgo.toISOString());
  t.leads.getRange(2, createdColumn).setValue(longAgo);
  assert.equal(t.gas.purgeDrafts(), 1);
  assert.equal(t.leads.getLastRow(), 2);
  assert.equal(t.leads.rowObject(2)['Lead ID'], kept.lead.reference);
  assert.notEqual(t.leads.rowObject(2)['Lead ID'], old.lead.reference);
});

test('a quotation is created from the template with every placeholder filled', () => {
  const t = ready();
  const settings = t.spreadsheet.getSheetByName('Settings');
  assert.equal(settings.cell(8, 1), 'Bank name');
  settings.getRange(8, 2).setValue('First National Bank');
  t.gas.settingsCache_ = null; // each real Apps Script run starts with a fresh cache
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  const record = t.gas.rowObject_(t.leads.getRange(2, 1, 1, 31).getValues()[0]);
  const url = t.gas.createQuotationForRow_(t.leads, 2, record);
  const quote = [...t.docs.values()].find((d) => d.name.startsWith(`Quotation ${draft.lead.reference}`));
  assert.ok(quote, 'copy saved in Quotes');
  const text = quote.text();
  assert.doesNotMatch(text, /\{\{/);
  assert.match(text, /12,000 pads \(1,200 packs of 10\)/);
  assert.match(text, /R0\.40 per pad \(R4\.00 per pack\)/);
  assert.match(text, /R4,800\.00/);
  assert.match(text, /Delivery to Polokwane depot/);
  assert.match(text, /First National Bank/);
  assert.equal(t.leads.rowObject(2)['Quote link'], url);
  assert.equal(t.leads.rowObject(2).Status, 'Quoted');
});

test('email replies become Gmail drafts, never sent automatically', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  const sentBefore = t.sent.length;
  const record = t.gas.rowObject_(t.leads.getRange(2, 1, 1, 31).getValues()[0]);
  t.gas.draftReplyForRecord_(record, 1);
  assert.equal(t.drafts.length, 1);
  assert.equal(t.drafts[0].to, 'thandi@example.co.za');
  assert.match(t.drafts[0].subject, new RegExp(draft.lead.reference));
  assert.match(t.drafts[0].body, /^Dear Thandi Mokoena/);
  assert.doesNotMatch(t.drafts[0].body, /\{\{/);
  assert.equal(t.sent.length, sentBefore);
  assert.equal(t.gas.EMAIL_TEMPLATES.length, 7);
});

test('Vercel config: the page may call Apps Script, and server files are not deployed', () => {
  const fs = require('node:fs');
  const root = path.join(__dirname, '..');
  const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const headers = Object.fromEntries(vercel.headers[0].headers.map((h) => [h.key, h.value]));
  const csp = headers['Content-Security-Policy'];
  assert.match(csp, /connect-src 'self' https:\/\/script\.google\.com https:\/\/script\.googleusercontent\.com/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /script-src 'self'(?! 'unsafe)/);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  const ignored = fs.readFileSync(path.join(root, '.vercelignore'), 'utf8').split('\n').map((l) => l.trim());
  for (const entry of ['server/', 'tests/', 'data/', 'docs/', 'apps-script/', 'dist/']) assert.ok(ignored.includes(entry), entry);
});

// ---------------------------------------------------------------- artwork uploads

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake image bytes')]);
const b64 = (buffer) => buffer.toString('base64');
const upload = (t, draft, fileName, buffer, extra = {}) =>
  t.post({ action: 'upload', ref: draft.lead.reference, token: draft.editToken, fileName, data: b64(buffer), ...extra });
const artworkFolders = (t) => [...t.drive.items.values()].filter((i) => i.kind === 'folder' && i.name === 'Customisation artwork');

test('setup creates the Customisation artwork folder and the hidden artwork column', () => {
  const t = ready();
  assert.equal(artworkFolders(t).length, 1);
  assert.ok(t.properties.get('ARTWORK_FOLDER_ID'));
  assert.equal(t.leads.cell(1, M.REGISTER_COLUMNS.length + 7), '_artwork');
});

test('a PNG logo is saved in the lead\'s own folder, recorded on the lead and shown in the Sheet', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  const reply = upload(t, draft, 'My Logo (final).png', PNG);
  assert.equal(reply.status, 200);
  assert.equal(reply.count, 1);
  const folder = [...t.drive.items.values()].find((i) => i.kind === 'folder' && i.name === draft.lead.reference);
  assert.ok(folder, 'a folder per reference');
  assert.equal(folder.parent.name, 'Customisation artwork');
  const file = [...t.drive.items.values()].find((i) => i.kind === 'file' && i.parent === folder);
  assert.equal(file.name, `${draft.lead.reference}_artwork_1_My-Logo-final.png`, 'the visitor\'s file name is cleaned');
  assert.equal(file.blob.contentType, 'image/png');
  assert.equal(t.leads.rowObject(2)['Stickers/Decals'], 'Yes · 1 artwork file');
  // The draft can be restored with its files listed, and the customer sees only names and sizes.
  const view = t.post({ action: 'get', ref: draft.lead.reference, token: draft.editToken });
  assert.deepEqual(view.lead.artwork.map((f) => f.name), [file.name]);
  assert.equal(JSON.stringify(view).includes('drive.google.com'), false, 'no Drive link reaches the browser');
});

test('the team email links to the artwork folder, and the customer email confirms the files', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  upload(t, draft, 'logo.png', PNG);
  upload(t, draft, 'brief.pdf', Buffer.from('%PDF-1.4 fake'));
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  const [team, customer] = t.sent;
  assert.match(team.htmlBody, /Open artwork files/);
  assert.match(team.body, /Artwork files \(2 artwork files\): https:\/\/drive\.google\.com\/drive\/folders\//);
  assert.match(customer.body, /We received 2 artwork files/);
  assert.match(customer.body, /additional costs, quoted separately/);
});

test('without artwork the customer is told how to send it', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  assert.match(t.sent[1].body, new RegExp(`email your logo or artwork to .* quoting ${draft.lead.reference}`));
  assert.match(t.sent[0].body, /Artwork uploaded: none yet/);
});

test('uploads are refused for the wrong content, type, size, token, state and volume', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  // A script renamed to .png, and a type we do not accept
  assert.equal(upload(t, draft, 'evil.png', Buffer.from('<script>alert(1)</script>')).status, 415);
  assert.equal(upload(t, draft, 'tool.exe', Buffer.from('MZ\u0090\u0000')).status, 415);
  assert.equal(upload(t, draft, 'photo.jpg', PNG).status, 415, 'content must match the extension');
  assert.equal(upload(t, draft, 'logo.png', Buffer.alloc(0)).status, 415);
  assert.equal(t.post({ action: 'upload', ref: draft.lead.reference, token: draft.editToken, fileName: 'a.png', data: '!!!not base64!!!' }).status, 415);
  // Too big: 10 MB + 1 byte
  assert.equal(upload(t, draft, 'big.png', Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)])).status, 413);
  // Wrong or missing token, unknown reference
  assert.equal(t.post({ action: 'upload', ref: draft.lead.reference, token: 'a'.repeat(64), fileName: 'a.png', data: b64(PNG) }).status, 404);
  assert.equal(t.post({ action: 'upload', ref: 'PLH-00000000', token: draft.editToken, fileName: 'a.png', data: b64(PNG) }).status, 404);
  assert.equal(t.post({ action: 'upload', ref: draft.lead.reference, fileName: 'a.png', data: b64(PNG) }).status, 404);
  // Upload fields on any other action are tampering
  assert.equal(t.post({ action: 'update', ref: draft.lead.reference, token: draft.editToken, requirements: REQUIREMENTS, data: b64(PNG) }).status, 400);
  assert.equal([...t.drive.items.values()].filter((i) => i.kind === 'file' && /artwork/.test(i.name)).length, 0, 'nothing was saved');

  // Five files fit; the sixth does not
  for (let i = 1; i <= 5; i += 1) assert.equal(upload(t, draft, `logo${i}.png`, PNG).status, 200);
  assert.equal(upload(t, draft, 'logo6.png', PNG).status, 429);

  // Not after the enquiry is submitted
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  assert.equal(upload(t, draft, 'late.png', PNG).status, 409);
});

test('only an upload may be large; every other request still stops at 8 KB', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  const filler = 'x'.repeat(9000);
  assert.equal(t.post({ action: 'update', ref: draft.lead.reference, token: draft.editToken, requirements: REQUIREMENTS, website: filler }).status, 413);
  // An upload body that does not start with the upload action cannot use the larger allowance.
  const sneaky = JSON.stringify({ ref: draft.lead.reference, action: 'upload', data: filler });
  assert.equal(t.post(sneaky).status, 413);
  // Beyond even the upload allowance
  assert.equal(t.post(`{"action":"upload","data":"${'A'.repeat(15 * 1024 * 1024)}"}`).status, 413);
});

test('uploads share the site-wide hourly cap', () => {
  const t = ready();
  t.gas.LIMITS.uploadsPerHour = 2;
  const first = t.post({ action: 'create', requirements: REQUIREMENTS });
  const second = t.post({ action: 'create', requirements: REQUIREMENTS, idempotencyKey: 'key-00000002' });
  assert.equal(upload(t, first, 'a.png', PNG).status, 200);
  assert.equal(upload(t, second, 'b.png', PNG).status, 200);
  assert.equal(upload(t, first, 'c.png', PNG).status, 429);
});

test('SVG and EPS logos are accepted; an SVG with a script outside an svg document is not', () => {
  const t = ready();
  const draft = t.post({ action: 'create', requirements: REQUIREMENTS });
  assert.equal(upload(t, draft, 'logo.svg', Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')).status, 200);
  assert.equal(upload(t, draft, 'logo.eps', Buffer.from('%!PS-Adobe-3.0 EPSF-3.0')).status, 200);
  assert.equal(upload(t, draft, 'logo.ai', Buffer.from('%PDF-1.5 illustrator')).status, 200);
  assert.equal(upload(t, draft, 'x.svg', Buffer.from('<html><script>alert(1)</script></html>')).status, 415);
});

test('the customisation and delivery answers reach the Sheet row and the team email', () => {
  const t = ready();
  const draft = t.post({
    action: 'create',
    requirements: { ...REQUIREMENTS, packagingOption: 'own-bag', packagingNotes: 'Our logo in teal', deliveryType: 'multiple', deliveryProximity: '40 km from Polokwane' },
  });
  assert.equal(draft.status, 200);
  t.post({ action: 'submit', ref: draft.lead.reference, token: draft.editToken, contact: CONTACT });
  const row = t.leads.rowObject(2);
  assert.equal(row['Stickers/Decals'], 'Yes · Own bag');
  assert.equal(row['Delivery point'], 'Polokwane depot (Many smaller loads to various destinations; nearest major centre: 40 km from Polokwane)');
  const team = t.sent[0].body;
  assert.match(team, /Customisation option: Packed into my own bag \(brand developers\)/);
  assert.match(team, /Extra details: Our logo in teal/);
  assert.match(team, /Delivery type: Many smaller loads to various destinations/);
  assert.match(team, /Nearest major centre: 40 km from Polokwane/);
  assert.match(team, /additional cost for the customer's own account/);
});
