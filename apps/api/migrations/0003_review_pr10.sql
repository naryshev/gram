ALTER TABLE hcs_cache
  ADD COLUMN IF NOT EXISTS initial_transaction_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS chunk_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS chunk_total INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS payer_account_id TEXT;

ALTER TABLE idempotency
  ADD COLUMN IF NOT EXISTS account TEXT,
  ADD COLUMN IF NOT EXISTS topic_id TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'done';

UPDATE idempotency
SET account = COALESCE(account, '0.0.0'),
    topic_id = COALESCE(topic_id, '0.0.0')
WHERE account IS NULL OR topic_id IS NULL;

ALTER TABLE idempotency
  ALTER COLUMN account SET NOT NULL,
  ALTER COLUMN topic_id SET NOT NULL;

ALTER TABLE idempotency DROP CONSTRAINT IF EXISTS idempotency_pkey;

CREATE UNIQUE INDEX IF NOT EXISTS idempotency_scope_uidx
  ON idempotency (account, topic_id, key);

CREATE TABLE IF NOT EXISTS ws_tickets (
  ticket_hash TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_pk TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
