'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('../shared/lead-schema');
const ids = require('../server/lead-id');
const { FileLeadStore } = require('../server/lead-store');
const { toLeadRegisterRow, REGISTER_COLUMNS, buildCustomerAcknowledgement, buildInternalNotification, buildWhatsAppLink, signPayload } = require('../server/integrations');

test('lead references look like PLH-8F3A92C7 and are unique', () => {
  const seen = new Set();
  for (let i = 0; i < 20000; i += 1) {
    const ref = ids.createLeadReference();
    assert.match(ref, ids.REFERENCE_PATTERN);
    seen.add(ref);
  }
  assert.ok(seen.size >= 19990, 'collisions should be vanishingly rare');
});

test('reference generation retries on collision and fails loudly if it cannot', () => {
  const sequence = [Buffer.from('aaaaaaaa', 'hex'), Buffer.from('bbbbbbbb', 'hex')];
  const ref = ids.createUniqueLeadReference((r) => r === 'PLH-AAAAAAAA', { randomBytes: () => sequence.shift() });
  assert.equal(ref, 'PLH-BBBBBBBB');
  assert.throws(() => ids.createUniqueLeadReference(() => true, { attempts: 3 }));
});

test('edit tokens are random, stored only as hashes and compared safely', () => {
  const token = ids.createEditToken();
  assert.ok(token.length >= 43);
  assert.notEqual(token, ids.createEditToken());
  const hash = ids.hashToken(token);
  assert.ok(ids.tokenMatches(token, hash));
  assert.ok(!ids.tokenMatches(`${token}x`, hash));
  assert.ok(!ids.tokenMatches('', hash));
  assert.ok(!ids.tokenMatches(undefined, hash));
});

test('requirement validation', () => {
  const good = { quantity: 5000, targetUnitPriceCents: 40, packaging: true, delivery: false, leadType: 'own-brand' };
  assert.ok(S.validateRequirements({ ...good, targetUnitPriceCents: 5 }).ok, 'prices below R4.00 per pack are allowed');
  assert.ok(S.validateRequirements({ ...good, targetUnitPriceCents: 0 }).errors.targetUnitPriceCents, 'a price of R0 cannot be saved');
  assert.ok(S.validateRequirements({ ...good, targetUnitPriceCents: -1 }).errors.targetUnitPriceCents);
  assert.ok(S.validateRequirements({ ...good, targetUnitPriceCents: 301 }).errors.targetUnitPriceCents);
  assert.ok(S.validateRequirements({ ...good, targetUnitPriceCents: 0.355 }).errors.targetUnitPriceCents);
  assert.ok(S.validateRequirements({ ...good, targetUnitPriceCents: undefined }).errors.targetUnitPriceCents);
  assert.ok(S.validateRequirements(good).ok);
  assert.ok(S.validateRequirements({ ...good, quantity: 0 }).errors.quantity);
  assert.ok(S.validateRequirements({ ...good, quantity: 5000001 }).errors.quantity);
  assert.ok(S.validateRequirements({ ...good, quantity: 5000000 }).ok);
  assert.ok(S.validateRequirements({ ...good, quantity: 10.5 }).errors.quantity);
  assert.ok(S.validateRequirements({ ...good, leadType: 'not-a-type' }).errors.leadType);
  assert.ok(S.validateRequirements({ ...good, packaging: 'yes' }).errors.packaging);
  assert.equal(S.validateRequirements(null).ok, false);
  // Delivery point is optional, cleaned and length-limited
  assert.equal(S.validateRequirements(good).value.deliveryPoint, '');
  assert.equal(S.validateRequirements({ ...good, deliveryPoint: '  Polokwane\n depot ' }).value.deliveryPoint, 'Polokwane depot');
  assert.ok(S.validateRequirements({ ...good, deliveryPoint: 'x'.repeat(161) }).errors.deliveryPoint);
  assert.ok(S.validateRequirements({ ...good, deliveryPoint: 42 }).errors.deliveryPoint);
});

test('"Other" needs a short description, kept only for "Other"', () => {
  const good = { quantity: 5000, targetUnitPriceCents: 40, packaging: true, delivery: false, leadType: 'other' };
  assert.ok(S.validateRequirements(good).errors.leadTypeOther);
  assert.ok(S.validateRequirements({ ...good, leadTypeOther: ' x ' }).errors.leadTypeOther);
  assert.ok(S.validateRequirements({ ...good, leadTypeOther: 'x'.repeat(81) }).errors.leadTypeOther);
  assert.ok(S.validateRequirements({ ...good, leadTypeOther: 7 }).errors.leadTypeOther);
  const ok = S.validateRequirements({ ...good, leadTypeOther: '  School governing\n body ' });
  assert.ok(ok.ok);
  assert.equal(ok.value.leadTypeOther, 'School governing body');
  // Ignored for every other option
  assert.equal(S.validateRequirements({ ...good, leadType: 'procurement', leadTypeOther: 'stray text' }).value.leadTypeOther, '');
  assert.equal(S.describeLeadType(ok.value, 'register'), 'Other: School governing body');
  assert.equal(S.describeLeadType(ok.value), 'Other – School governing body');
  assert.equal(S.describeLeadType({ leadType: 'procurement' }, 'register'), 'Procurement');
});

test('contact validation: email required, phone recommended but optional, consent required', () => {
  const base = { fullName: 'Thandi Mokoena', location: 'Polokwane', email: 'Thandi@Example.co.za', privacyConsent: true };
  const ok = S.validateContact(base);
  assert.ok(ok.ok);
  assert.equal(ok.value.email, 'thandi@example.co.za');
  assert.equal(ok.value.phone, '');
  assert.equal(ok.value.whatsappConsent, false);

  assert.ok(S.validateContact({ ...base, email: 'not-an-email' }).errors.email);
  assert.ok(S.validateContact({ ...base, fullName: ' ' }).errors.fullName);
  assert.ok(S.validateContact({ ...base, location: '' }).errors.location);
  assert.ok(S.validateContact({ ...base, phone: '12' }).errors.phone);
  assert.ok(S.validateContact({ ...base, phone: '+27 82 123 4567' }).ok);
  assert.ok(S.validateContact({ ...base, privacyConsent: false }).errors.privacyConsent);
  assert.equal(S.validateContact({ ...base, fullName: 'A\u0000B  C' }).value.fullName, 'A B C');
});

test('file store persists atomically and reloads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plh-store-'));
  const file = path.join(dir, 'leads.json');
  const store = await new FileLeadStore(file).init();
  await store.insert({ id: 'PLH-00000001', status: 'DRAFT', updatedAt: new Date().toISOString(), history: [] });
  await Promise.all([
    store.update('PLH-00000001', (lead) => { lead.a = 1; }),
    store.update('PLH-00000001', (lead) => { lead.b = 2; }),
  ]);
  const reopened = await new FileLeadStore(file).init();
  assert.deepEqual({ a: reopened.get('PLH-00000001').a, b: reopened.get('PLH-00000001').b }, { a: 1, b: 2 });
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);
  await assert.rejects(store.insert({ id: 'PLH-00000001' }));
});

test('expired drafts are purged; submitted leads are kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plh-purge-'));
  const store = await new FileLeadStore(path.join(dir, 'leads.json')).init();
  const old = new Date(Date.now() - 40 * 864e5).toISOString();
  await store.insert({ id: 'PLH-0000000A', status: 'DRAFT', updatedAt: old });
  await store.insert({ id: 'PLH-0000000B', status: 'SUBMITTED', updatedAt: old });
  await store.insert({ id: 'PLH-0000000C', status: 'DRAFT', updatedAt: new Date().toISOString() });
  assert.equal(await store.purgeDrafts(30 * 864e5), 1);
  assert.deepEqual(store.list().map((l) => l.id).sort(), ['PLH-0000000B', 'PLH-0000000C']);
});

test('lead register row matches the Google Sheets columns', () => {
  const lead = {
    id: 'PLH-8F3A92C7', createdAt: '2026-11-19T08:00:00.000Z', status: 'SUBMITTED',
    requirements: { quantity: 20000, packs: 2000, unitPriceCents: 30, totalCents: 600000, targetUnitPriceCents: 25, targetPackPriceCents: 250, targetTotalCents: 500000, packaging: true, delivery: false, leadType: 'tender-secured' },
    contact: { fullName: 'A Buyer', company: 'Org', location: 'Durban', email: 'a@b.co.za', phone: '' },
  };
  const row = toLeadRegisterRow(lead);
  assert.deepEqual(Object.keys(row), REGISTER_COLUMNS);
  assert.deepEqual(REGISTER_COLUMNS.slice(0, 4), ['Lead ID', 'Status', 'Submitted', 'Created']);
  // Money is in rands as numbers so the sheet can total it
  assert.equal(row['Price wanted /pad'], 0.25);
  assert.equal(row['Price wanted /pack'], 2.5);
  assert.equal(row['Customer total'], 5000);
  assert.equal(row['Our price /pad'], 0.3);
  assert.equal(row['Our total'], 6000);
  assert.equal(row['Quantity (pads)'], 20000);
  assert.equal(row['Packs of 10'], 2000);
  assert.equal(row['Single pads'], 0);
  assert.equal(row['Lead Type'], 'Tender');
  assert.equal(row.Status, 'Submitted');
  assert.equal(row['Stickers/Decals'], 'Yes');
  assert.equal(row.Delivery, 'Collect');
  assert.equal(row['Delivery point'], '');
  assert.equal(row['Staff notes'], '');
  assert.match(buildCustomerAcknowledgement(lead).text, /quote request, not a confirmed order/);
  assert.doesNotMatch(buildCustomerAcknowledgement(lead).text, /indicative price/i);
  assert.doesNotMatch(buildInternalNotification(lead).text, /indicative price/i);
  // WhatsApp consent is stored on lead.consent, not lead.contact
  const optedIn = { ...lead, submittedAt: lead.createdAt, consent: { whatsappFollowUp: true } };
  assert.match(buildInternalNotification(optedIn).text, /WhatsApp follow-up permitted: Yes/);
  assert.match(buildInternalNotification({ ...optedIn, consent: { whatsappFollowUp: false } }).text, /WhatsApp follow-up permitted: No/);
});

test('submitted enquiries are emailed to the business address and the customer via the Apps Script', async () => {
  const { createNotifier } = require('../server/integrations');
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(JSON.parse(init.body).payload)); return { ok: true }; };
  const env = { APPS_SCRIPT_WEBHOOK_URL: 'https://script.example/exec', APPS_SCRIPT_SHARED_SECRET: 's' };
  const notifier = createNotifier({ env, fetchImpl, logger: { error() {} } });
  assert.deepEqual(notifier.status(), { googleSheets: true, email: true, businessEmail: 'Nextgeneration.ai7.0@gmail.com', whatsapp: false });
  const lead = {
    id: 'PLH-0000000A', createdAt: 't', submittedAt: 't', status: 'SUBMITTED', consent: { whatsappFollowUp: false },
    requirements: { quantity: 100, packs: 10, unitPriceCents: 30, totalCents: 3000, targetUnitPriceCents: 30, targetPackPriceCents: 300, targetTotalCents: 3000, packaging: false, delivery: true, deliveryPoint: 'Durban', leadType: 'own-brand' },
    contact: { fullName: 'A Buyer', company: '', location: 'Durban', email: 'buyer@example.co.za', phone: '' },
  };
  await notifier.leadEvent('lead.draft_saved', { ...lead, status: 'DRAFT', contact: null });
  await notifier.leadEvent('lead.submitted', lead);
  assert.equal(sent[0].emails.length, 0, 'drafts send no email');
  const [internal, ack] = sent[1].emails;
  assert.equal(internal.to, 'Nextgeneration.ai7.0@gmail.com');
  assert.equal(internal.replyTo, 'buyer@example.co.za');
  assert.equal(ack.to, 'buyer@example.co.za');
  assert.equal(ack.replyTo, 'Nextgeneration.ai7.0@gmail.com');
  assert.match(ack.text, /PLH-0000000A/);
  assert.equal(createNotifier({ env: { ...env, BUSINESS_EMAIL: 'sales@example.co.za' }, fetchImpl }).status().businessEmail, 'sales@example.co.za');
  assert.equal(createNotifier({ env: {} }).status().email, false, 'no email until the Apps Script is configured');
});

test('WhatsApp links only exist for a configured number and carry the reference', () => {
  assert.equal(buildWhatsAppLink('', 'PLH-1'), null);
  assert.match(buildWhatsAppLink('+27 11 000 0000', 'PLH-8F3A92C7'), /^https:\/\/wa\.me\/27110000000\?text=.*PLH-8F3A92C7/);
  assert.equal(signPayload('x', 'secret').length, 64);
});

test('customisation and delivery answers are validated, cleaned and only kept when they apply', () => {
  const good = { quantity: 5000, targetUnitPriceCents: 40, packaging: true, delivery: true, leadType: 'own-brand' };
  const ok = S.validateRequirements({ ...good, packagingOption: 'stickers', packagingNotes: '  Logo\n in teal ', deliveryType: 'single', deliveryProximity: ' 40 km from Polokwane ' });
  assert.ok(ok.ok);
  assert.deepEqual([ok.value.packagingOption, ok.value.packagingNotes, ok.value.deliveryType, ok.value.deliveryProximity], ['stickers', 'Logo in teal', 'single', '40 km from Polokwane']);
  assert.ok(S.validateRequirements({ ...good, packagingOption: 'gold-plated' }).errors.packagingOption);
  assert.ok(S.validateRequirements({ ...good, deliveryType: 'drone' }).errors.deliveryType);
  assert.ok(S.validateRequirements({ ...good, packagingNotes: 'x'.repeat(1001) }).errors.packagingNotes);
  assert.ok(S.validateRequirements({ ...good, deliveryProximity: 'x'.repeat(121) }).errors.deliveryProximity);
  // Not customising / collecting: the answers are dropped
  const dropped = S.validateRequirements({ ...good, packaging: false, delivery: false, packagingOption: 'stickers', packagingNotes: 'x', deliveryType: 'single', deliveryProximity: 'y' });
  assert.deepEqual([dropped.value.packagingOption, dropped.value.packagingNotes, dropped.value.deliveryType, dropped.value.deliveryProximity], ['', '', '', '']);
  // Older drafts without the new fields still validate
  assert.ok(S.validateRequirements(good).ok);
});
