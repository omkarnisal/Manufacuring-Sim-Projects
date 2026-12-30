# MIDC LedgerPulse

B2B accounting automation for MIDC manufacturing/job-work businesses: local **TallyPrime / Tally.ERP 9** → morning PDF Receivables/Payables digest to the owner (WhatsApp + Gmail) + **approval-gated** debtor payment reminders. No accidental spam: reminders queue as `PENDING_APPROVAL` by default, `DRY_RUN=true` by default.

## Architecture

```
Office PC (LAN/NAT)                     Cloud
┌─────────────────────┐   HTTPS + API key + HMAC   ┌──────────────────────────────┐
│ Tally :9000 (XML)   │ ─────────────────────────▶ │ apps/api  REST + scheduler   │
│ connector/ agent    │   normalized snapshot      │ apps/web  owner dashboard    │
└─────────────────────┘                            │ Postgres (db/schema.sql)     │
Manual XML upload fallback ──────────────────────▶ │ Redis/BullMQ (prod jobs)     │
                                                   │ WhatsApp / Gmail adapters    │
                                                   └──────────────────────────────┘
```

**Choices (v1, deliberately lean):** Node.js everywhere, **zero npm dependencies** so mock mode runs anywhere with just Node ≥18. The API/dashboard/scheduler/PDF/providers are real working code against a JSON store; production swaps are isolated behind interfaces: JSON store → PostgreSQL (`db/schema.sql`, `tenant_id` on every table), in-process scheduler → BullMQ/pg-boss, **real WhatsApp Cloud API + Gmail API adapters** (`apps/api/providers.js`, template + document + PDF-attachment, retry/backoff, sandbox under DRY_RUN), built-in PDF writer → Playwright HTML-to-PDF, static dashboard → Next.js if/when needed. Shared logic (INR Indian formatting, aging buckets, Tally XML parser, HMAC, AES-256-GCM secret encryption, PII redaction) lives in `packages/shared`.

## Quickstart (mock mode, no Tally needed)

```bash
cd midc-ledgerpulse
npm test                 # 16 tests: INR, aging, XML/CSV parse, KPIs, approval gate, PDF, crypto, providers (mock fetch), API e2e
npm start                # http://localhost:4000  (dashboard + API, seeded from mock fixture)
npm run connector:mock   # in another terminal: pushes mock Tally snapshot via connector
```

Open http://localhost:4000 — KPI cards, debtors/creditors, reminder queue (Generate → Approve/Reject), connector health, settings. Digest PDF: http://localhost:4000/api/digest.pdf

## How it works

- **Ingestion:** `connector/connector.js` polls Tally's XML endpoint (default `http://localhost:9000`; in Tally: F1 → Settings → Connectivity → enable ODBC/XML server, port 9000), parses Sundry Debtors/Creditors, open bills, due dates, phone/email/GSTIN, and POSTs a normalized snapshot to `/api/sync` with `x-api-key` + HMAC `x-signature`. Idempotent via `raw_xml_hash`. Retry with exponential backoff; heartbeat recorded. Manual fallback: `POST /api/upload` with Tally XML body.
- **Aging:** buckets `current / 0–30 / 31–60 / 61–90 / 90+` by due date; total + overdue for receivables and payables; INR formatting `₹12,45,000.00`.
- **Morning digest:** scheduler checks every 30s against per-tenant `digestTime` (default `08:30` Asia/Kolkata), generates PDF (KPIs, top debtors/creditors, aging, sync-stale >24h warning), delivers via Gmail/WhatsApp adapters (sandbox console unless credentials set and `DRY_RUN=false`).
- **Reminders:** overdue debtors only; skips `paused`/`do_not_remind`, balance < `minBalance` (default ₹5,000), and anyone reminded within `cadenceDays` (default 7, cooldown dedupe). Queued `PENDING_APPROVAL`; owner approves/rejects (message editable on approve) in dashboard. `AUTO_SEND` only via `PUT /api/settings {"autoSend":true,"confirmAutoSend":true}` and still respects quiet hours (default 21:00–08:00 IST). Every send writes an immutable audit row (recipient redacted, payload hash, provider message ID, status, retries) — `GET /api/audit`.

## API

`GET /api/health` · `GET /api/overview` · `GET /api/parties?type=debtor|creditor&q=&bucket=0-30` · `POST /api/sync` (connector) · `POST /api/upload` (XML) · `GET/POST /api/reminders[/generate]` · `POST /api/reminders/:id/approve|reject` · `POST /api/reminders/approve-all` · `POST /api/test-send` · `POST /api/parties/:id/pause` · `GET /api/digest.pdf` · `POST /api/digest/run` · `GET/PUT /api/settings` · `GET /api/audit`

## Config (env)

| Var | Default | Notes |
|---|---|---|
| `PORT` | 4000 | API + dashboard |
| `DRY_RUN` | `true` | **Keep true until providers are wired + tested.** Tests never send real messages. |
| `CONNECTOR_API_KEY` / `CONNECTOR_HMAC_SECRET` | — | If set, `/api/sync` enforces both |
| `TALLY_URL` | `http://localhost:9000` | Connector only |
| `LEDGERPULSE_URL` | `http://localhost:4000` | Connector only |
| `WHATSAPP_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID` (+ `WHATSAPP_TEMPLATE_NAME`) | — | Live WhatsApp when `DRY_RUN=false`; template params: party, company, overdue, total |
| `GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN` (+ `GMAIL_FROM`) | — | Live Gmail (OAuth refresh flow, PDF attachment) when `DRY_RUN=false` |
| `OWNER_TOKEN` | — | If set, dashboard API requires `x-owner-token` (health + connector sync exempt) |
| `PUBLIC_URL` | — | Base URL so WhatsApp digest can link the PDF document |
| `MASTER_KEY` | — | 32-byte hex for AES-256-GCM credential encryption (`packages/shared`) |

## Docker (production shape)

```bash
docker compose up --build   # Postgres (schema auto-applied) + Redis + API on :4000
```

## Repo structure

```
apps/api/server.js        REST API, scheduler, PDF digest, approval workflow, audit
apps/api/providers.js     WhatsApp Cloud API + Gmail API adapters (sandbox under DRY_RUN)
apps/web/index.html       Owner dashboard (KPIs, parties, reminder queue, health, settings)
connector/connector.js    Local Tally polling agent (retry/backoff, HMAC-signed push, --mock mode)
connector/fixtures/       Mock Tally XML (fictional MIDC parties)
packages/shared/index.js  INR formatter, aging engine, Tally XML parser, HMAC, AES-256-GCM, redaction
db/schema.sql             PostgreSQL multi-tenant schema
tests/                    node:test suite (16 tests)
PILOT.md                  First-customer go-live checklist
docker-compose.yml        Postgres + Redis + API
```

## Next steps to production

1. Follow `PILOT.md`: Meta template approval, Gmail OAuth, connector on the Tally PC, parser validation vs real Tally.
2. Wire Postgres store (schema ready) + multi-tenancy; move scheduler to BullMQ/pg-boss.
3. Package connector as a Windows service installer (NSSM/pkg) with auto-update.
4. WhatsApp delivery-status webhooks (sent/delivered/read) into audit log.
5. Pilot with 3–5 Bhosari/Chakan job-work shops on approval-gated mode before enabling AUTO_SEND for anyone.
