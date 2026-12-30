'use strict';
/* Real messaging adapters (zero deps, global fetch). Sandbox unless DRY_RUN=false AND credentials set.
   WhatsApp: Meta Cloud API (graph.facebook.com). Outside the 24h customer-service window Meta requires
   an approved template — set WHATSAPP_TEMPLATE_NAME (+ language) for debtor reminders; free-form text is
   used when no template is configured (works inside 24h window / test numbers).
   Gmail: OAuth2 refresh-token flow -> Gmail API users.messages.send with RFC822 MIME (PDF attachment). */
const crypto = require('crypto');
const { redact } = require('../../packages/shared');

/** Normalize Indian mobile to E.164 digits for WhatsApp (919876543210). Returns null if implausible. */
function normalizePhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) d = '91' + d;
  return /^91[6-9]\d{9}$/.test(d) || (/^\d{11,15}$/.test(d) && !d.startsWith('91')) ? d : null;
}
class ProviderError extends Error {
  constructor(msg, { status = 0, retryable = false, code = '' } = {}) { super(msg); this.status = status; this.retryable = retryable; this.code = code; }
}
const retryableStatus = s => s === 429 || s >= 500;

function createProviders(env = process.env, fetchFn = globalThis.fetch) {
  const dryRun = env.DRY_RUN !== 'false';
  const wa = { token: env.WHATSAPP_TOKEN || '', phoneId: env.WHATSAPP_PHONE_NUMBER_ID || '',
    template: env.WHATSAPP_TEMPLATE_NAME || '', templateLang: env.WHATSAPP_TEMPLATE_LANG || 'en',
    apiVersion: env.WHATSAPP_API_VERSION || 'v21.0' };
  const gm = { clientId: env.GMAIL_CLIENT_ID || '', clientSecret: env.GMAIL_CLIENT_SECRET || '',
    refreshToken: env.GMAIL_REFRESH_TOKEN || '', from: env.GMAIL_FROM || 'me' };
  let gmailAccess = null; // {token, exp}

  const sandbox = (channel, to, summary) => {
    console.log(`[sandbox ${channel}]`, redact(to), redact(summary));
    return { id: 'sandbox-' + crypto.randomUUID(), status: 'SANDBOX', channel };
  };
  async function httpJson(url, opts, channel) {
    let res;
    try { res = await fetchFn(url, opts); }
    catch (e) { throw new ProviderError(`${channel} network error: ${e.message}`, { retryable: true }); }
    const text = await res.text(); let body = {}; try { body = JSON.parse(text); } catch { /* keep */ }
    if (!res.ok) {
      const detail = body.error?.message || body.error_description || text.slice(0, 200);
      throw new ProviderError(`${channel} HTTP ${res.status}: ${detail}`,
        { status: res.status, retryable: retryableStatus(res.status), code: String(body.error?.code || '') });
    }
    return body;
  }

  /** opts: {templateParams?: string[], documentUrl?, documentName?} */
  async function whatsapp(to, message, opts = {}) {
    if (dryRun || !wa.token) return sandbox('whatsapp', to, message);
    if (!wa.phoneId) throw new ProviderError('WHATSAPP_PHONE_NUMBER_ID not set', { code: 'CONFIG' });
    const phone = normalizePhone(to);
    if (!phone) throw new ProviderError(`invalid WhatsApp number: ${redact(to)}`, { code: 'INVALID_RECIPIENT' });
    let payload;
    if (opts.documentUrl) {
      payload = { messaging_product: 'whatsapp', to: phone, type: 'document',
        document: { link: opts.documentUrl, filename: opts.documentName || 'digest.pdf', caption: message.slice(0, 1024) } };
    } else if (wa.template && opts.templateParams) {
      payload = { messaging_product: 'whatsapp', to: phone, type: 'template',
        template: { name: wa.template, language: { code: wa.templateLang },
          components: [{ type: 'body', parameters: opts.templateParams.map(t => ({ type: 'text', text: String(t) })) }] } };
    } else {
      payload = { messaging_product: 'whatsapp', to: phone, type: 'text', text: { body: message.slice(0, 4096) } };
    }
    const body = await httpJson(`https://graph.facebook.com/${wa.apiVersion}/${wa.phoneId}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${wa.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, 'whatsapp');
    return { id: body.messages?.[0]?.id || '', status: 'QUEUED', channel: 'whatsapp' };
  }

  async function gmailToken() {
    if (gmailAccess && gmailAccess.exp > Date.now() + 60000) return gmailAccess.token;
    const body = await httpJson('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: gm.clientId, client_secret: gm.clientSecret,
        refresh_token: gm.refreshToken, grant_type: 'refresh_token' }).toString(),
    }, 'gmail-oauth');
    gmailAccess = { token: body.access_token, exp: Date.now() + (body.expires_in || 3600) * 1000 };
    return gmailAccess.token;
  }
  /** opts: {attachment?: {name, content:Buffer, type?}, html?} */
  async function gmail(to, subject, message, opts = {}) {
    if (dryRun || !gm.refreshToken) return sandbox('gmail', to, subject);
    if (!gm.clientId || !gm.clientSecret) throw new ProviderError('GMAIL_CLIENT_ID/SECRET not set', { code: 'CONFIG' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to || '')) throw new ProviderError(`invalid email: ${redact(to)}`, { code: 'INVALID_RECIPIENT' });
    const boundary = 'lp_' + crypto.randomUUID();
    const parts = [
      `From: ${gm.from}`, `To: ${to}`, `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
      'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
      `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', '', message,
    ];
    if (opts.html) parts.push(`--${boundary}`, 'Content-Type: text/html; charset=UTF-8', '', opts.html);
    if (opts.attachment) parts.push(`--${boundary}`,
      `Content-Type: ${opts.attachment.type || 'application/pdf'}; name="${opts.attachment.name}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${opts.attachment.name}"`, '',
      opts.attachment.content.toString('base64').replace(/(.{76})/g, '$1\r\n'));
    parts.push(`--${boundary}--`);
    const raw = Buffer.from(parts.join('\r\n')).toString('base64url');
    const token = await gmailToken();
    const body = await httpJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw }),
    }, 'gmail');
    return { id: body.id || '', status: 'QUEUED', channel: 'gmail' };
  }

  /** Send with bounded retry on retryable errors (429/5xx/network). Never retries in sandbox. */
  async function sendWithRetry(fn, { attempts = 3, baseMs = 500, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
      try { const r = await fn(); return { ...r, retryCount: i - 1 }; }
      catch (e) { lastErr = e; if (!e.retryable || i === attempts) { e.retryCount = i - 1; throw e; } await sleep(baseMs * 2 ** (i - 1)); }
    }
    throw lastErr;
  }

  const configured = () => ({
    dryRun,
    whatsapp: dryRun ? 'sandbox (DRY_RUN)' : wa.token ? (wa.phoneId ? (wa.template ? `live template:${wa.template}` : 'live text') : 'missing WHATSAPP_PHONE_NUMBER_ID') : 'sandbox (no token)',
    gmail: dryRun ? 'sandbox (DRY_RUN)' : gm.refreshToken ? (gm.clientId && gm.clientSecret ? 'live' : 'missing GMAIL_CLIENT_ID/SECRET') : 'sandbox (no refresh token)',
  });
  return { whatsapp, gmail, sendWithRetry, configured };
}
module.exports = { createProviders, normalizePhone, ProviderError };
