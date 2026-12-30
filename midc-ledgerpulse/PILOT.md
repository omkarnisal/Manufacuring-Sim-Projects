# Pilot readiness checklist (first customer)

Goal: one MIDC shop live on **approval-gated** reminders. `AUTO_SEND` stays OFF for the whole pilot.

## 1. Before the customer visit
- [ ] Deploy API+dashboard (Docker/Vercel+host) with `DRY_RUN=true`, `OWNER_TOKEN` set, HTTPS.
- [ ] Set `CONNECTOR_API_KEY` + `CONNECTOR_HMAC_SECRET` (long random strings) on server.
- [ ] Meta WhatsApp: business number verified, Cloud API token + `WHATSAPP_PHONE_NUMBER_ID`,
      template `payment_reminder` approved with 4 body params:
      `{{1}}` party name, `{{2}}` company, `{{3}}` overdue amount, `{{4}}` total outstanding.
      Suggested template text: "Namaste {{1}}, gentle reminder from {{2}}: {{3}} is overdue
      (total outstanding {{4}}). Please share payment date. Dhanyavaad."
- [ ] Gmail: Google Cloud project, Gmail API enabled, OAuth client, refresh token (scope `gmail.send`).
- [ ] `GET /api/health` shows provider status; fix anything saying "missing …".

## 2. At the customer's office (30–45 min)
- [ ] TallyPrime: F1 → Settings → Connectivity → enable XML/ODBC server, port 9000. Note company name.
- [ ] Check ledger masters: Sundry Debtors/Creditors have mobile numbers (WhatsApp) / emails filled.
      Missing phone = reminder falls back to email or fails with FAILED_NO_CONTACT (visible in queue).
- [ ] Install Node LTS on the Tally PC, copy `connector/`, create `config.json` from
      `config.example.json`, run `node connector.js --once`, confirm dashboard shows real parties.
- [ ] **Validate parser against real Tally output** — compare 3–5 party balances + aging vs Tally's
      own outstanding report. If mismatch, save the raw XML (with permission) and adjust parser/request.
- [ ] Run connector as a Windows service (NSSM: `nssm install LedgerPulseConnector node connector.js`)
      so it survives reboots/logoff. Set poll interval 15 min.
- [ ] Owner settings: digest time (e.g. 08:30 IST), owner WhatsApp/email, cadence 7d, min balance ₹5,000.

## 3. Go-live sequence (do not skip steps)
1. `DRY_RUN=true`: generate reminders, owner approves → sandbox logs only. Owner reviews wording.
2. Set `DRY_RUN=false`, use **Send test to me** (owner number only). Confirm WhatsApp + Gmail arrive.
3. Approve ONE real debtor reminder (friendly party). Confirm delivery + audit row.
4. Daily digest next morning: PDF received on WhatsApp/email, numbers match Tally.
5. Only then: routine approval-gated operation. Discuss AUTO_SEND after 2–4 clean weeks.

## 4. Guardrails already in code
Approval gate default ON · AUTO_SEND needs explicit confirm · quiet hours 21:00–08:00 IST ·
7-day cooldown dedupe · min-balance threshold · per-party pause/opt-out (preserved across syncs) ·
immutable audit log with payload hash · DRY_RUN default · connector API key + HMAC ·
owner-token gate on API · PII redacted in logs/audit.

## 5. Known limits to tell the customer honestly
- Single-tenant JSON store in this build (Postgres schema ready in `db/schema.sql` for multi-tenant).
- WhatsApp free-form text only works inside Meta's 24h window; template mode is the production path.
- Digest PDF is a clean text-layout PDF (Playwright renderer is a later polish).
- Parser validated on fixture shape; real-Tally validation is step 2 above.
