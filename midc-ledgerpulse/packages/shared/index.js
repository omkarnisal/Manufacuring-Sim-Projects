'use strict';
const crypto = require('crypto');

/** Indian numbering: 1245000 -> 12,45,000.00 */
function formatINR(n) {
  const neg = n < 0; const abs = Math.abs(Number(n) || 0);
  const [int, dec] = abs.toFixed(2).split('.');
  let s = int;
  if (int.length > 3) {
    const last3 = int.slice(-3); let rest = int.slice(0, -3); const parts = [];
    while (rest.length > 2) { parts.unshift(rest.slice(-2)); rest = rest.slice(0, -2); }
    if (rest) parts.unshift(rest);
    s = parts.join(',') + ',' + last3;
  }
  return `${neg ? '-' : ''}₹${s}.${dec}`;
}
function daysBetween(a, b) { return Math.floor((new Date(b) - new Date(a)) / 86400000); }
function agingBucket(dueDate, asOf = new Date()) {
  const overdue = daysBetween(dueDate, asOf);
  if (overdue <= 0) return 'current';
  if (overdue <= 30) return '0-30';
  if (overdue <= 60) return '31-60';
  if (overdue <= 90) return '61-90';
  return '90+';
}
function computeAging(parties, asOf = new Date()) {
  const buckets = { current: 0, '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
  let total = 0, overdue = 0;
  for (const p of parties) for (const bill of p.bills || []) {
    const amt = Number(bill.amount) || 0; total += amt;
    const b = agingBucket(bill.dueDate, asOf); buckets[b] += amt;
    if (b !== 'current') overdue += amt;
  }
  return { buckets, total, overdue };
}
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'i')); return m ? m[1].trim() : ''; };
const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
/** Parses Tally-style XML: LEDGER blocks with BILL.REFERENCE children (fixture + export shape). */
function parseTallyXML(xml) {
  const company = decode(tag(xml, 'COMPANYNAME') || tag(xml, 'SVCURRENTCOMPANY') || 'Unknown Company');
  const parties = [];
  const ledgerRe = /<LEDGER\b[^>]*>([\s\S]*?)<\/LEDGER>/gi; let m;
  while ((m = ledgerRe.exec(xml))) {
    const block = m[1];
    const parent = decode(tag(block, 'PARENT'));
    const type = /creditor/i.test(parent) ? 'creditor' : /debtor/i.test(parent) ? 'debtor' : null;
    if (!type) continue;
    const bills = [];
    const billRe = /<BILL\.?REFERENCE\b[^>]*>([\s\S]*?)<\/BILL\.?REFERENCE>/gi; let b;
    while ((b = billRe.exec(block))) {
      const bb = b[1];
      bills.push({
        ref: decode(tag(bb, 'NAME') || tag(bb, 'BILLNAME')),
        date: tag(bb, 'DATE') || tag(bb, 'BILLDATE'),
        dueDate: tag(bb, 'DUEDATE') || tag(bb, 'DATE'),
        amount: Math.abs(parseFloat(tag(bb, 'AMOUNT') || tag(bb, 'OPENINGBALANCE') || '0')),
      });
    }
    if (!bills.length) {
      const bal = Math.abs(parseFloat(tag(block, 'CLOSINGBALANCE') || tag(block, 'OPENINGBALANCE') || '0'));
      if (bal) bills.push({ ref: 'OPENING', date: new Date().toISOString().slice(0, 10), dueDate: new Date().toISOString().slice(0, 10), amount: bal });
    }
    parties.push({
      name: decode(tag(block, 'NAME')), type, phone: tag(block, 'LEDGERPHONE') || tag(block, 'PHONE'),
      email: tag(block, 'EMAIL'), gstin: tag(block, 'PARTYGSTIN') || tag(block, 'GSTIN'),
      creditDays: parseInt(tag(block, 'CREDITPERIOD') || '30', 10) || 30, bills,
      balance: bills.reduce((s, x) => s + x.amount, 0),
    });
  }
  return { company, parties, rawXmlHash: crypto.createHash('sha256').update(xml).digest('hex') };
}
function signPayload(secret, body) { return crypto.createHmac('sha256', secret).update(body).digest('hex'); }
function verifySignature(secret, body, sig) {
  if (!secret || !sig) return false;
  const expected = signPayload(secret, body);
  return expected.length === sig.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}
/** AES-256-GCM for stored provider credentials. key = 32-byte hex/base64 env master key. */
function encryptSecret(plain, keyHex) {
  const key = Buffer.from(keyHex, keyHex.length === 64 ? 'hex' : 'base64');
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
function decryptSecret(payload, keyHex) {
  const key = Buffer.from(keyHex, keyHex.length === 64 ? 'hex' : 'base64');
  const [iv, tagB, enc] = payload.split('.').map(x => Buffer.from(x, 'base64'));
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tagB);
  return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
}
const redact = s => String(s).replace(/(\+?91)?[6-9]\d{9}/g, '***PHONE***').replace(/[\w.]+@[\w.]+/g, '***EMAIL***');
/** CSV fallback: name,type(debtor|creditor),phone,email,gstin,billRef,billDate,dueDate,amount — one row per bill. */
function parsePartiesCSV(csv) {
  const rows = String(csv).trim().split(/\r?\n/).filter(Boolean);
  if (rows.length < 2) return { company: 'CSV Import', parties: [], rawXmlHash: crypto.createHash('sha256').update(csv).digest('hex') };
  const split = line => line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
  const head = split(rows[0]).map(h => h.toLowerCase());
  const idx = n => head.indexOf(n);
  const byKey = new Map();
  for (const line of rows.slice(1)) {
    const c = split(line); const get = n => (idx(n) >= 0 ? c[idx(n)] || '' : '');
    const name = get('name'); if (!name) continue;
    const type = /creditor|payable/i.test(get('type')) ? 'creditor' : 'debtor';
    const key = name.toLowerCase() + '|' + type;
    if (!byKey.has(key)) byKey.set(key, { name, type, phone: get('phone'), email: get('email'), gstin: get('gstin'), creditDays: 30, bills: [], balance: 0 });
    const amount = Math.abs(parseFloat(get('amount') || '0')) || 0;
    if (amount) byKey.get(key).bills.push({ ref: get('billref') || 'CSV', date: get('billdate'), dueDate: get('duedate') || get('billdate'), amount });
  }
  const parties = [...byKey.values()];
  parties.forEach(p => { p.balance = p.bills.reduce((s, b) => s + b.amount, 0); });
  return { company: 'CSV Import', parties, rawXmlHash: crypto.createHash('sha256').update(csv).digest('hex') };
}
module.exports = { formatINR, agingBucket, computeAging, parseTallyXML, parsePartiesCSV, signPayload, verifySignature, encryptSecret, decryptSecret, redact, daysBetween };
