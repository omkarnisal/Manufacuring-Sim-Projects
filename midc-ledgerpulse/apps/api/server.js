'use strict';
/* MIDC LedgerPulse API — zero-dependency Node (mock mode). Production: swap JSON store for Postgres (db/schema.sql),
   scheduler for BullMQ/pg-boss, providers for WhatsApp Cloud API / Gmail API. Interfaces stay the same. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { formatINR, computeAging, parseTallyXML, parsePartiesCSV, verifySignature, redact } = require('../../packages/shared');
const { createProviders } = require('./providers');

const ROOT = path.join(__dirname, '..', '..');
const STORE_FILE = process.env.STORE_FILE || path.join(__dirname, 'data.json');
const DRY_RUN = process.env.DRY_RUN !== 'false'; // default ON: never silently send real messages
const API_KEY = process.env.CONNECTOR_API_KEY || '';
const HMAC_SECRET = process.env.CONNECTOR_HMAC_SECRET || '';

function seedStore() {
  const xml = fs.readFileSync(path.join(ROOT, 'connector/fixtures/tally-mock.xml'), 'utf8');
  const snap = parseTallyXML(xml);
  return {
    tenant_id: 'demo-tenant', company: snap.company, lastSync: new Date().toISOString(), rawXmlHash: snap.rawXmlHash,
    parties: snap.parties.map((p, i) => ({ id: 'party-' + (i + 1), paused: false, doNotRemind: false, lastRemindedAt: null, ...p })),
    reminders: [], audit: [], heartbeats: [],
    settings: { digestTime: '08:30', timezone: 'Asia/Kolkata', cadenceDays: 7, minBalance: 5000, autoSend: false, quietStart: 21, quietEnd: 8, ownerPhone: '', ownerEmail: '' },
    lastDigestDate: null,
  };
}
function loadStore() {
  try { return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); }
  catch { const s = seedStore(); saveStore(s); return s; }
}
function saveStore(s) { const tmp = STORE_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(s, null, 2)); fs.renameSync(tmp, STORE_FILE); } // atomic
/** Merge a fresh snapshot, preserving owner state (pause/opt-out/cooldown) matched by GSTIN or name. */
function mergeParties(oldParties, snapParties) {
  const key = p => (p.gstin ? 'g:' + p.gstin.toUpperCase() : 'n:' + String(p.name).toLowerCase().trim()) + '|' + p.type;
  const old = new Map((oldParties || []).map(p => [key(p), p]));
  return snapParties.map((p, i) => { const prev = old.get(key(p)) || {};
    return { id: prev.id || 'party-' + (i + 1), paused: !!prev.paused, doNotRemind: !!prev.doNotRemind, lastRemindedAt: prev.lastRemindedAt || null, ...p }; });
}

function overview(store, asOf = new Date()) {
  const debtors = store.parties.filter(p => p.type === 'debtor');
  const creditors = store.parties.filter(p => p.type === 'creditor');
  const rec = computeAging(debtors, asOf), pay = computeAging(creditors, asOf);
  const syncAgeHours = (Date.now() - new Date(store.lastSync)) / 3600000;
  const top = list => [...list].sort((a, b) => b.balance - a.balance).slice(0, 5)
    .map(p => ({ name: p.name, balance: p.balance, balanceINR: formatINR(p.balance) }));
  return {
    company: store.company, lastSync: store.lastSync, syncStale: syncAgeHours > 24,
    kpis: { totalReceivables: rec.total, overdueReceivables: rec.overdue, totalPayables: pay.total, netPosition: rec.total - pay.total },
    kpisINR: Object.fromEntries(Object.entries({ totalReceivables: rec.total, overdueReceivables: rec.overdue, totalPayables: pay.total, netPosition: rec.total - pay.total }).map(([k, v]) => [k, formatINR(v)])),
    agingReceivables: rec.buckets, agingPayables: pay.buckets, topDebtors: top(debtors), topCreditors: top(creditors),
  };
}
const providers = createProviders(); // sandbox unless DRY_RUN=false + credentials (see providers.js)
function audit(store, entry) {
  store.audit.push({ ts: new Date().toISOString(), payloadHash: crypto.createHash('sha256').update(entry.message || '').digest('hex'), retryCount: 0, ...entry, message: undefined });
}
async function sendReminder(store, r) {
  const party = store.parties.find(p => p.id === r.partyId);
  const to = party ? (r.channel === 'whatsapp' ? party.phone : party.email) : '';
  if (!to) { r.status = 'FAILED'; audit(store, { reminderId: r.id, recipient: '', channel: r.channel, message: r.message, deliveryStatus: 'FAILED_NO_CONTACT' }); return r; }
  try {
    const opts = r.channel === 'whatsapp'
      ? { templateParams: [party.name, store.company, formatINR(r.amount), formatINR(party.balance)] } : {};
    const res = await providers.sendWithRetry(() => providers[r.channel](to, r.message, opts));
    r.status = 'SENT'; r.sentAt = new Date().toISOString(); party.lastRemindedAt = r.sentAt;
    audit(store, { reminderId: r.id, recipient: redact(to), channel: r.channel, message: r.message, providerMessageId: res.id, deliveryStatus: res.status, retryCount: res.retryCount || 0 });
  } catch (e) { // provider failure must not crash the queue; owner can re-approve/retry
    r.status = 'FAILED'; r.error = e.message;
    audit(store, { reminderId: r.id, recipient: redact(to), channel: r.channel, message: r.message, deliveryStatus: 'FAILED_PROVIDER', retryCount: e.retryCount || 0 });
  }
  return r;
}
function inQuietHours(settings, date = new Date()) {
  const istHour = Number(new Intl.DateTimeFormat('en-IN', { hour: 'numeric', hour12: false, timeZone: settings.timezone }).format(date));
  return settings.quietStart > settings.quietEnd ? (istHour >= settings.quietStart || istHour < settings.quietEnd)
    : (istHour >= settings.quietStart && istHour < settings.quietEnd);
}
/** Queue reminders for overdue debtors. Approval gate ON unless settings.autoSend explicitly true. */
async function generateReminders(store, asOf = new Date()) {
  const created = [];
  for (const p of store.parties.filter(x => x.type === 'debtor')) {
    if (p.paused || p.doNotRemind || p.balance < store.settings.minBalance) continue;
    const aging = computeAging([p], asOf);
    if (aging.overdue <= 0) continue;
    if (p.lastRemindedAt && (asOf - new Date(p.lastRemindedAt)) / 86400000 < store.settings.cadenceDays) continue; // cooldown dedupe
    const dedupeKey = `${p.id}:${asOf.toISOString().slice(0, 10)}`;
    if (store.reminders.some(r => r.dedupeKey === dedupeKey)) continue;
    const message = `Namaste ${p.name}, gentle reminder from ${store.company}: ${formatINR(aging.overdue)} is overdue (total outstanding ${formatINR(p.balance)}). Please share payment date. Dhanyavaad.`;
    const r = { id: crypto.randomUUID(), partyId: p.id, partyName: p.name, channel: p.phone ? 'whatsapp' : 'gmail', message, amount: aging.overdue, status: 'PENDING_APPROVAL', dedupeKey, createdAt: asOf.toISOString() };
    store.reminders.push(r); created.push(r);
    if (store.settings.autoSend && !inQuietHours(store.settings, asOf)) await sendReminder(store, r);
  }
  return created;
}
/* ---- Minimal deterministic PDF (no deps). Swap for Playwright HTML-to-PDF in production. ---- */
function buildDigestPdf(store, asOf = new Date()) {
  const o = overview(store, asOf);
  const lines = [
    'MIDC LedgerPulse - Morning Digest', store.company, `Date: ${asOf.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}`,
    o.syncStale ? 'WARNING: Tally sync is over 24 hours old' : `Last Tally sync: ${store.lastSync}`, '',
    `Total Receivables: ${o.kpisINR.totalReceivables}`, `Overdue Receivables: ${o.kpisINR.overdueReceivables}`,
    `Total Payables: ${o.kpisINR.totalPayables}`, `Net Position: ${o.kpisINR.netPosition}`, '',
    'Aging (Receivables):', ...Object.entries(o.agingReceivables).map(([k, v]) => `  ${k} days: ${formatINR(v).replace('₹', 'Rs. ')}`), '',
    'Top Debtors:', ...o.topDebtors.map(p => `  ${p.name}: ${p.balanceINR.replace('₹', 'Rs. ')}`), '',
    'Top Creditors:', ...o.topCreditors.map(p => `  ${p.name}: ${p.balanceINR.replace('₹', 'Rs. ')}`),
  ].map(l => l.replace(/[^\x20-\x7E]/g, ''));
  const content = 'BT /F1 13 Tf 50 800 Td ' + lines.map((l, i) => `${i ? '0 -18 Td ' : ''}(${l.replace(/[()\\]/g, '\\$&')}) Tj`).join(' ') + ' ET';
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let pdf = '%PDF-1.4\n'; const offsets = [];
  objs.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map(o2 => String(o2).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}
async function runDigest(store) {
  const pdf = buildDigestPdf(store); const o = overview(store);
  const summary = `LedgerPulse: Receivables ${o.kpisINR.totalReceivables} (overdue ${o.kpisINR.overdueReceivables}), Payables ${o.kpisINR.totalPayables}, Net ${o.kpisINR.netPosition}.${o.syncStale ? ' WARNING sync >24h old.' : ''}`;
  const results = [];
  if (store.settings.ownerEmail) results.push(await providers.gmail(store.settings.ownerEmail, 'Morning receivables digest', summary, { attachment: { name: 'digest.pdf', content: pdf } }));
  if (store.settings.ownerPhone) results.push(await providers.whatsapp(store.settings.ownerPhone, summary, process.env.PUBLIC_URL ? { documentUrl: process.env.PUBLIC_URL.replace(/\/$/, '') + '/api/digest.pdf', documentName: 'digest.pdf' } : {}));
  audit(store, { recipient: 'owner', channel: 'digest', message: summary, deliveryStatus: results.length ? 'SENT_OR_SANDBOX' : 'GENERATED_ONLY' });
  store.lastDigestDate = new Date().toISOString().slice(0, 10);
  return { summary, pdfBytes: pdf.length, deliveries: results };
}
/* ---- HTTP API ---- */
function createServer(store = loadStore()) {
  const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x'); const chunks = [];
    let size = 0; for await (const c of req) { size += c.length; if (size > 5 * 1024 * 1024) return send(res, 413, { error: 'body too large (5MB)' }); chunks.push(c); }
    const raw = Buffer.concat(chunks).toString();
    const json = () => { try { return JSON.parse(raw || '{}'); } catch { return {}; } };
    try {
      const ownerToken = process.env.OWNER_TOKEN || '';
      const publicPath = ['/', '/index.html', '/api/health', '/api/sync'].includes(url.pathname);
      if (ownerToken && !publicPath && req.headers['x-owner-token'] !== ownerToken) return send(res, 401, { error: 'owner token required' });
      if (url.pathname === '/' || url.pathname === '/index.html')
        return send(res, 200, fs.readFileSync(path.join(ROOT, 'apps/web/index.html'), 'utf8'), 'text/html');
      if (url.pathname === '/api/health') return send(res, 200, { ok: true, dryRun: DRY_RUN, providers: providers.configured(), company: store.company, parties: store.parties.length, lastSync: store.lastSync, syncStale: (Date.now() - new Date(store.lastSync)) > 86400000, heartbeats: store.heartbeats.slice(-5) });
      if (url.pathname === '/api/overview') return send(res, 200, overview(store));
      if (url.pathname === '/api/parties') {
        const type = url.searchParams.get('type'), bucket = url.searchParams.get('bucket'), q = (url.searchParams.get('q') || '').toLowerCase();
        return send(res, 200, store.parties.filter(p => (!type || p.type === type) && p.name.toLowerCase().includes(q) &&
          (!bucket || computeAging([p]).buckets[bucket] > 0)));
      }
      if (url.pathname === '/api/sync' && req.method === 'POST') { // connector push: API key + HMAC
        if (API_KEY && req.headers['x-api-key'] !== API_KEY) return send(res, 401, { error: 'bad api key' });
        if (HMAC_SECRET && !verifySignature(HMAC_SECRET, raw, req.headers['x-signature'])) return send(res, 401, { error: 'bad signature' });
        const snap = raw.trim().startsWith('<') ? parseTallyXML(raw) : json();
        if (snap.rawXmlHash && snap.rawXmlHash === store.rawXmlHash) return send(res, 200, { ok: true, idempotent: true });
        store.company = snap.company || store.company; store.rawXmlHash = snap.rawXmlHash || null; store.lastSync = new Date().toISOString();
        store.parties = mergeParties(store.parties, snap.parties || []);
        store.heartbeats.push({ ts: store.lastSync, parties: store.parties.length }); saveStore(store);
        return send(res, 200, { ok: true, parties: store.parties.length });
      }
      if (url.pathname === '/api/upload' && req.method === 'POST') { // manual CSV/XML fallback (XML body)
        const snap = raw.trim().startsWith('<') ? parseTallyXML(raw) : parsePartiesCSV(raw);
        if (snap.company !== 'CSV Import') store.company = snap.company;
        store.parties = mergeParties(store.parties, snap.parties); store.rawXmlHash = snap.rawXmlHash;
        store.lastSync = new Date().toISOString(); saveStore(store); return send(res, 200, { ok: true, parties: store.parties.length });
      }
      if (url.pathname === '/api/reminders' && req.method === 'GET') return send(res, 200, store.reminders);
      if (url.pathname === '/api/reminders/generate' && req.method === 'POST') { const c = await generateReminders(store); saveStore(store); return send(res, 200, { created: c.length, reminders: c }); }
      const m = url.pathname.match(/^\/api\/reminders\/([\w-]+)\/(approve|reject)$/);
      if (m && req.method === 'POST') {
        const r = store.reminders.find(x => x.id === m[1]); if (!r) return send(res, 404, { error: 'not found' });
        if (m[2] === 'approve' && !['PENDING_APPROVAL', 'FAILED'].includes(r.status)) return send(res, 409, { error: 'already ' + r.status });
        if (json().message) r.message = String(json().message).slice(0, 2000);
        if (m[2] === 'reject') r.status = 'REJECTED';
        else { r.status = 'APPROVED'; await sendReminder(store, r); }
        saveStore(store); return send(res, 200, r);
      }
      if (url.pathname === '/api/reminders/approve-all' && req.method === 'POST') {
        const pending = store.reminders.filter(r => r.status === 'PENDING_APPROVAL');
        for (const r of pending) { r.status = 'APPROVED'; await sendReminder(store, r); }
        saveStore(store); return send(res, 200, { approved: pending.length, sent: pending.filter(r => r.status === 'SENT').length, failed: pending.filter(r => r.status === 'FAILED').length });
      }
      if (url.pathname === '/api/test-send' && req.method === 'POST') { // owner-only sanity check, respects DRY_RUN
        const { channel } = json(); const to = channel === 'gmail' ? store.settings.ownerEmail : store.settings.ownerPhone;
        if (!to) return send(res, 400, { error: 'set owner phone/email in settings first' });
        const msg = 'LedgerPulse test message — reminders are approval-gated, nothing sends without your OK.';
        const res2 = channel === 'gmail' ? await providers.gmail(to, 'LedgerPulse test', msg) : await providers.whatsapp(to, msg);
        audit(store, { recipient: redact(to), channel: channel || 'whatsapp', message: msg, providerMessageId: res2.id, deliveryStatus: res2.status });
        saveStore(store); return send(res, 200, res2);
      }
      const pm = url.pathname.match(/^\/api\/parties\/([\w-]+)\/pause$/);
      if (pm && req.method === 'POST') { const p = store.parties.find(x => x.id === pm[1]); if (p) p.paused = json().paused !== false; saveStore(store); return send(res, 200, p || { error: 'not found' }); }
      if (url.pathname === '/api/digest.pdf') return send(res, 200, buildDigestPdf(store), 'application/pdf');
      if (url.pathname === '/api/digest/run' && req.method === 'POST') { const r = await runDigest(store); saveStore(store); return send(res, 200, r); }
      if (url.pathname === '/api/audit') return send(res, 200, store.audit);
      if (url.pathname === '/api/settings' && req.method === 'GET') return send(res, 200, store.settings);
      if (url.pathname === '/api/settings' && req.method === 'PUT') {
        const body = json();
        if (body.autoSend === true && body.confirmAutoSend !== true) return send(res, 400, { error: 'AUTO_SEND needs explicit confirmAutoSend:true' });
        const clean = {};
        if (body.digestTime !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.digestTime)) return send(res, 400, { error: 'digestTime must be HH:MM' }); clean.digestTime = body.digestTime; }
        for (const k of ['cadenceDays', 'minBalance', 'quietStart', 'quietEnd']) if (body[k] !== undefined) { const v = Number(body[k]); if (!Number.isFinite(v) || v < 0) return send(res, 400, { error: k + ' must be a non-negative number' }); clean[k] = v; }
        for (const k of ['ownerPhone', 'ownerEmail', 'timezone']) if (body[k] !== undefined) clean[k] = String(body[k]).slice(0, 120);
        if (body.autoSend !== undefined) clean.autoSend = !!body.autoSend;
        Object.assign(store.settings, clean); saveStore(store); return send(res, 200, store.settings);
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) { console.error(redact(e.message)); return send(res, 500, { error: e.message }); }
  });
}
if (require.main === module) {
  const store = loadStore(); const port = process.env.PORT || 4000;
  createServer(store).listen(port, () => console.log(`LedgerPulse API http://localhost:${port} DRY_RUN=${DRY_RUN}`));
  setInterval(async () => { // daily digest scheduler (IST, per-tenant time)
    const now = new Date();
    const ist = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: store.settings.timezone }).format(now);
    if (ist === store.settings.digestTime && store.lastDigestDate !== now.toISOString().slice(0, 10)) { await runDigest(store); saveStore(store); }
  }, 30000);
}
module.exports = { seedStore, overview, generateReminders, buildDigestPdf, runDigest, createServer, inQuietHours, mergeParties, providers };
