ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS binding_text TEXT,
  ADD COLUMN IF NOT EXISTS binding_sig TEXT,
  ADD COLUMN IF NOT EXISTS binding_key_type TEXT,
  ADD COLUMN IF NOT EXISTS linked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS linked_consensus_ts TEXT,
  ADD COLUMN IF NOT EXISTS dir_topic TEXT;

CREATE TABLE IF NOT EXISTS device_prepares (
  account TEXT NOT NULL,
  device_pk TEXT NOT NULL,
  device_id TEXT NOT NULL,
  inbox_topic TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (account, device_pk)
);

CREATE TABLE IF NOT EXISTS relay_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blob_usage (
  account TEXT NOT NULL,
  day DATE NOT NULL,
  bytes BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (account, day)
);

CREATE INDEX IF NOT EXISTS key_packages_claim_idx
  ON key_packages (account, device_id, last_resort, claimed_at);

CREATE UNIQUE INDEX IF NOT EXISTS key_packages_last_resort_uidx
  ON key_packages (account, device_id)
  WHERE last_resort = true AND claimed_at IS NULL;

ALTER TABLE invites
  ALTER COLUMN server_id DROP NOT NULL;

ALTER TABLE invites
  ADD COLUMN IF NOT EXISTS conversation_id TEXT,
  ADD COLUMN IF NOT EXISTS max_uses INTEGER,
  ADD COLUMN IF NOT EXISTS uses INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS invite_redemptions (
  code TEXT NOT NULL REFERENCES invites(code),
  account TEXT NOT NULL,
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (code, account)
);
