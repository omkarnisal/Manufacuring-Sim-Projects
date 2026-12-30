-- MIDC LedgerPulse — PostgreSQL schema (production). Mock/demo mode uses a JSON store with the same shapes.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE tenants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, created_at timestamptz DEFAULT now());
CREATE TABLE companies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES tenants(id), name text NOT NULL, gstin text, UNIQUE(tenant_id,name));
CREATE TABLE snapshots (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, company_id uuid NOT NULL REFERENCES companies(id),
  sync_timestamp timestamptz NOT NULL DEFAULT now(), raw_xml_hash text NOT NULL, UNIQUE(company_id, raw_xml_hash));
CREATE TABLE parties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, company_id uuid NOT NULL REFERENCES companies(id),
  name text NOT NULL, type text CHECK(type IN ('debtor','creditor')), phone text, email text, gstin text, credit_days int DEFAULT 30,
  paused boolean DEFAULT false, do_not_remind boolean DEFAULT false, UNIQUE(company_id,name,type));
CREATE TABLE bills (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, party_id uuid NOT NULL REFERENCES parties(id),
  ref text NOT NULL, bill_date date, due_date date, amount numeric(14,2) NOT NULL, UNIQUE(party_id,ref));
CREATE TABLE settings (tenant_id uuid PRIMARY KEY, digest_time text DEFAULT '08:30', timezone text DEFAULT 'Asia/Kolkata',
  reminder_cadence_days int DEFAULT 7, min_balance numeric DEFAULT 5000, auto_send boolean DEFAULT false,
  quiet_start int DEFAULT 21, quiet_end int DEFAULT 8, owner_phone text, owner_email text,
  whatsapp_key_enc text, gmail_secret_enc text); -- AES-256-GCM ciphertext only
CREATE TABLE reminders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, party_id uuid NOT NULL REFERENCES parties(id),
  channel text CHECK(channel IN ('whatsapp','gmail')), message text NOT NULL, amount numeric(14,2),
  status text DEFAULT 'PENDING_APPROVAL' CHECK(status IN ('PENDING_APPROVAL','APPROVED','REJECTED','SENT','FAILED')),
  dedupe_key text UNIQUE, created_at timestamptz DEFAULT now(), sent_at timestamptz);
CREATE TABLE audit_log (id bigserial PRIMARY KEY, tenant_id uuid NOT NULL, reminder_id uuid, recipient text, channel text,
  payload_hash text, provider_message_id text, delivery_status text, retry_count int DEFAULT 0, created_at timestamptz DEFAULT now());
CREATE TABLE connector_heartbeats (id bigserial PRIMARY KEY, tenant_id uuid NOT NULL, company_id uuid, last_seen timestamptz DEFAULT now(), parse_errors text);
CREATE INDEX ON parties(tenant_id,type); CREATE INDEX ON bills(due_date); CREATE INDEX ON reminders(tenant_id,status);
