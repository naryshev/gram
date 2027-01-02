-- Single-signature wallet sign-in (binding v2).
CREATE TABLE IF NOT EXISTS wallet_signin_challenges (
  nonce_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  account TEXT NOT NULL,
  device_pk TEXT NOT NULL,
  device_id TEXT NOT NULL,
  installation_id TEXT NOT NULL,
  network TEXT NOT NULL,
  domain TEXT NOT NULL,
  inbox_topic TEXT NOT NULL,
  dir_topic TEXT NOT NULL,
  revoke_device_id TEXT,
  message TEXT NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  signature_hash TEXT,
  result_device_id TEXT,
  result_replaced BOOLEAN,
  session_jti TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wallet_signin_challenges_expires_idx ON wallet_signin_challenges (expires_at);

-- 'binding-v2' for devices linked by wallet sign-in v2; NULL for legacy v1 bindings.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS binding_version TEXT;
