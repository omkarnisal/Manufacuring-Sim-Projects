'use strict';
/* Local Tally Connector — runs on the office Windows PC next to Tally.
   Polls Tally XML endpoint (default http://localhost:9000), pushes signed snapshot to cloud.
   Mock mode: node connector.js --mock   (uses fixtures/tally-mock.xml, no Tally needed) */
const fs = require('fs'), path = require('path');
const { parseTallyXML, signPayload } = require('../packages/shared');
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch { /* env-only */ }
const cfg = {
  tallyUrl: process.env.TALLY_URL || fileCfg.tallyUrl || 'http://localhost:9000',
  cloudUrl: process.env.LEDGERPULSE_URL || fileCfg.cloudUrl || 'http://localhost:4000',
  apiKey: process.env.CONNECTOR_API_KEY || fileCfg.apiKey || '',
  hmacSecret: process.env.CONNECTOR_HMAC_SECRET || fileCfg.hmacSecret || '',
  intervalMs: Number(process.env.POLL_INTERVAL_MS || fileCfg.intervalMs || 15 * 60 * 1000),
};
const TALLY_REQUEST = `<ENVELOPE><HEADER><TALLYREQUEST>Export Data</TALLYREQUEST></HEADER><BODY><EXPORTDATA><REQUESTDESC><REPORTNAME>List of Accounts</REPORTNAME></REQUESTDESC></EXPORTDATA></BODY></ENVELOPE>`;
async function fetchTallyXml(mock) {
  if (mock) return fs.readFileSync(path.join(__dirname, 'fixtures/tally-mock.xml'), 'utf8');
  const res = await fetch(cfg.tallyUrl, { method: 'POST', headers: { 'Content-Type': 'text/xml' }, body: TALLY_REQUEST });
  if (!res.ok) throw new Error('Tally HTTP ' + res.status);
  return res.text();
}
async function syncOnce(mock = false) {
  const xml = await fetchTallyXml(mock);
  const snapshot = parseTallyXML(xml);
  const body = JSON.stringify(snapshot);
  const headers = { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey };
  if (cfg.hmacSecret) headers['x-signature'] = signPayload(cfg.hmacSecret, body);
  const res = await fetch(cfg.cloudUrl + '/api/sync', { method: 'POST', headers, body });
  if (!res.ok) throw new Error('Cloud sync HTTP ' + res.status + ' ' + await res.text());
  console.log(new Date().toISOString(), 'synced', snapshot.company, snapshot.parties.length, 'parties');
  return snapshot;
}
async function main() {
  const mock = process.argv.includes('--mock'); let delay = 5000;
  for (;;) {
    try { await syncOnce(mock); delay = 5000; if (process.argv.includes('--once')) return; }
    catch (e) { console.error('sync failed:', e.message, 'retry in', delay / 1000, 's'); await new Promise(r => setTimeout(r, delay)); delay = Math.min(delay * 2, 300000); continue; }
    await new Promise(r => setTimeout(r, cfg.intervalMs));
  }
}
if (require.main === module) main();
module.exports = { syncOnce, fetchTallyXml };
