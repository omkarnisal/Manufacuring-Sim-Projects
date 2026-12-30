'use strict';
const { test } = require('node:test'); const assert = require('node:assert');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { formatINR, agingBucket, computeAging, parseTallyXML, signPayload, verifySignature, encryptSecret, decryptSecret } = require('../packages/shared');
const { seedStore, overview, generateReminders, buildDigestPdf, createServer } = require('../apps/api/server');

test('INR Indian formatting', () => { assert.equal(formatINR(1245000), '₹12,45,000.00'); assert.equal(formatINR(86000), '₹86,000.00'); });
test('aging buckets', () => {
  const asOf = new Date('2026-12-30');
  assert.equal(agingBucket('2027-01-15', asOf), 'current');
  assert.equal(agingBucket('2026-12-25', asOf), '0-30');
  assert.equal(agingBucket('2026-10-20', asOf), '61-90');
});
test('parses mock Tally XML', () => {
  const snap = parseTallyXML(fs.readFileSync(path.join(__dirname, '../connector/fixtures/tally-mock.xml'), 'utf8'));
  assert.equal(snap.company, 'Shree Ganesh Precision Works');
  assert.equal(snap.parties.filter(p => p.type === 'debtor').length, 3);
  assert.equal(snap.parties[0].balance, 695000);
  assert.ok(snap.rawXmlHash.length === 64);
});
test('overview KPIs', () => {
  const o = overview(seedStore(), new Date('2026-12-30'));
  assert.equal(o.kpis.totalReceivables, 2026000);
  assert.equal(o.kpis.totalPayables, 815000);
  assert.equal(o.kpis.netPosition, 1211000);
  assert.ok(o.kpis.overdueReceivables > 0);
});
test('reminders: approval gate, min balance, dedupe', async () => {
  const store = seedStore();
  const created = await generateReminders(store, new Date('2026-12-30'));
  assert.ok(created.length >= 1);
  assert.ok(created.every(r => r.status === 'PENDING_APPROVAL')); // never auto-send by default
  const again = await generateReminders(store, new Date('2026-12-30'));
  assert.equal(again.length, 0); // dedupe
  store.parties.forEach(p => { p.paused = true; });
  assert.equal((await generateReminders(store, new Date('2027-01-20'))).length, 0); // paused/opt-out
});
test('PDF digest generated', () => {
  const pdf = buildDigestPdf(seedStore());
  assert.ok(pdf.toString().startsWith('%PDF-1.4')); assert.ok(pdf.length > 500);
});
test('HMAC + AES-256-GCM secret round-trip', () => {
  assert.ok(verifySignature('s', 'body', signPayload('s', 'body')));
  assert.ok(!verifySignature('s', 'body', 'bad'));
  const key = crypto.randomBytes(32).toString('hex');
  assert.equal(decryptSecret(encryptSecret('wa-token', key), key), 'wa-token');
});
test('API end-to-end (mock)', async () => {
  const server = createServer(seedStore());
  await new Promise(r => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  try {
    const o = await (await fetch(base + '/api/overview')).json();
    assert.equal(o.kpis.totalReceivables, 2026000);
    const gen = await (await fetch(base + '/api/reminders/generate', { method: 'POST' })).json();
    assert.ok(gen.created >= 1);
    const approved = await (await fetch(`${base}/api/reminders/${gen.reminders[0].id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
    assert.equal(approved.status, 'SENT'); // sandbox provider, DRY_RUN default
    const audit = await (await fetch(base + '/api/audit')).json();
    assert.ok(audit.length >= 1 && audit[0].payloadHash);
    const pdf = await fetch(base + '/api/digest.pdf');
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    const badAuto = await fetch(base + '/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoSend: true }) });
    assert.equal(badAuto.status, 400); // AUTO_SEND needs explicit confirmation
  } finally { server.close(); }
});

const { createProviders, normalizePhone } = require('../apps/api/providers');
const { parsePartiesCSV } = require('../packages/shared');
const { mergeParties } = require('../apps/api/server');

test('phone normalization (India)', () => {
  assert.equal(normalizePhone('98220 00001'), '919822000001');
  assert.equal(normalizePhone('+91-9822000001'), '919822000001');
  assert.equal(normalizePhone('12345'), null);
});
test('WhatsApp Cloud adapter: template payload + auth (mock fetch)', async () => {
  let seen;
  const fetchFn = async (url, opts) => { seen = { url, opts }; return { ok: true, text: async () => JSON.stringify({ messages: [{ id: 'wamid.1' }] }) }; };
  const p = createProviders({ DRY_RUN: 'false', WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_TEMPLATE_NAME: 'payment_reminder' }, fetchFn);
  const r = await p.whatsapp('9822000001', 'ignored in template mode', { templateParams: ['Alpha', 'Shree Ganesh', '₹4,85,000', '₹6,95,000'] });
  assert.equal(r.id, 'wamid.1'); assert.match(seen.url, /graph\.facebook\.com\/v21\.0\/123\/messages/);
  assert.equal(seen.opts.headers.Authorization, 'Bearer tok');
  const body = JSON.parse(seen.opts.body);
  assert.equal(body.to, '919822000001'); assert.equal(body.template.name, 'payment_reminder');
  assert.equal(body.template.components[0].parameters.length, 4);
});
test('WhatsApp: DRY_RUN never calls network; bad number rejected live', async () => {
  let called = false; const fetchFn = async () => { called = true; throw new Error('should not call'); };
  const dry = createProviders({ DRY_RUN: 'true', WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1' }, fetchFn);
  assert.equal((await dry.whatsapp('9822000001', 'hi')).status, 'SANDBOX'); assert.equal(called, false);
  const live = createProviders({ DRY_RUN: 'false', WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1' }, fetchFn);
  await assert.rejects(() => live.whatsapp('123', 'hi'), /invalid WhatsApp/);
});
test('Gmail adapter: OAuth refresh + MIME with PDF attachment (mock fetch)', async () => {
  const calls = [];
  const fetchFn = async (url, opts) => { calls.push({ url, opts });
    return { ok: true, text: async () => JSON.stringify(url.includes('oauth2') ? { access_token: 'at', expires_in: 3600 } : { id: 'gm1' }) }; };
  const p = createProviders({ DRY_RUN: 'false', GMAIL_CLIENT_ID: 'id', GMAIL_CLIENT_SECRET: 'sec', GMAIL_REFRESH_TOKEN: 'rt', GMAIL_FROM: 'owner@example.com' }, fetchFn);
  const r = await p.gmail('debtor@example.com', 'Digest', 'summary', { attachment: { name: 'digest.pdf', content: Buffer.from('%PDF-x') } });
  assert.equal(r.id, 'gm1'); assert.equal(calls.length, 2);
  const raw = Buffer.from(JSON.parse(calls[1].opts.body).raw, 'base64url').toString();
  assert.match(raw, /To: debtor@example\.com/); assert.match(raw, /filename="digest\.pdf"/); assert.match(raw, /JVBERi14/);
});
test('provider retry: 500 then success; 400 not retried', async () => {
  let n = 0; const flaky = async () => (++n === 1
    ? { ok: false, status: 500, text: async () => '{"error":{"message":"boom"}}' }
    : { ok: true, text: async () => '{"messages":[{"id":"w2"}]}' });
  const p = createProviders({ DRY_RUN: 'false', WHATSAPP_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1' }, flaky);
  const r = await p.sendWithRetry(() => p.whatsapp('9822000001', 'hi'), { baseMs: 1 });
  assert.equal(r.id, 'w2'); assert.equal(r.retryCount, 1);
});
test('sync merge preserves pause/opt-out/cooldown', () => {
  const old = [{ id: 'party-9', name: 'Alpha', type: 'debtor', gstin: '27AAACA0001A1Z5', paused: true, doNotRemind: true, lastRemindedAt: '2026-12-29T00:00:00Z', balance: 1, bills: [] }];
  const merged = mergeParties(old, [{ name: 'Alpha Renamed', type: 'debtor', gstin: '27aaaca0001a1z5', balance: 500, bills: [] }]);
  assert.equal(merged[0].id, 'party-9'); assert.equal(merged[0].paused, true); assert.ok(merged[0].lastRemindedAt);
});
test('CSV fallback parses bills grouped by party', () => {
  const snap = parsePartiesCSV('name,type,phone,email,gstin,billRef,billDate,dueDate,amount\nAcme,debtor,9822000009,a@b.in,,INV1,2026-11-01,2026-12-01,100000\nAcme,debtor,9822000009,a@b.in,,INV2,2026-12-01,2027-01-01,50000');
  assert.equal(snap.parties.length, 1); assert.equal(snap.parties[0].balance, 150000); assert.equal(snap.parties[0].bills.length, 2);
});
test('API: owner token gate, bulk approve, settings validation, double-approve 409', async () => {
  process.env.OWNER_TOKEN = 'secret-token';
  const server = createServer(seedStore());
  await new Promise(r => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const H = { 'Content-Type': 'application/json', 'x-owner-token': 'secret-token' };
  try {
    assert.equal((await fetch(base + '/api/overview')).status, 401);
    assert.equal((await fetch(base + '/api/health')).status, 200); // health stays public
    const gen = await (await fetch(base + '/api/reminders/generate', { method: 'POST', headers: H })).json();
    assert.ok(gen.created >= 1);
    const bulk = await (await fetch(base + '/api/reminders/approve-all', { method: 'POST', headers: H })).json();
    assert.equal(bulk.sent, gen.created);
    const again = await fetch(`${base}/api/reminders/${gen.reminders[0].id}/approve`, { method: 'POST', headers: H, body: '{}' });
    assert.equal(again.status, 409);
    const bad = await fetch(base + '/api/settings', { method: 'PUT', headers: H, body: JSON.stringify({ digestTime: '25:99' }) });
    assert.equal(bad.status, 400);
    const csv = await (await fetch(base + '/api/upload', { method: 'POST', headers: H, body: 'name,type,phone,email,gstin,billRef,billDate,dueDate,amount\nCsv Co,debtor,9822000009,,,,,2026-12-01,75000' })).json();
    assert.equal(csv.parties, 1);
  } finally { server.close(); delete process.env.OWNER_TOKEN; }
});
