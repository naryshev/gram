-- Gram messaging app registry (additive, behind MESSAGING_APPS_ENABLED).

CREATE TABLE IF NOT EXISTS apps (
  app_id TEXT PRIMARY KEY CHECK (app_id ~ '^dapp_[0-9a-f]{32}$'),
  account TEXT NOT NULL,
  name TEXT NOT NULL,
  name_skeleton TEXT NOT NULL,
  domains JSONB NOT NULL,
  capabilities TEXT[] NOT NULL DEFAULT '{}',
  embed_origins JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
  registration_text TEXT NOT NULL,
  wallet_signature TEXT NOT NULL,
  wallet_key_type TEXT NOT NULL CHECK (wallet_key_type IN ('ed25519', 'ecdsa')),
  wallet_public_key_hex TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  approved_at TIMESTAMPTZ,
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS apps_live_account_uidx
  ON apps (account)
  WHERE status IN ('pending', 'approved');

CREATE INDEX IF NOT EXISTS apps_status_idx ON apps (status, created_at DESC);

CREATE TABLE IF NOT EXISTS app_challenges (
  challenge_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'admin_action', 'manage', 'revoke_all')),
  app_id TEXT,
  account TEXT NOT NULL,
  payload JSONB NOT NULL,
  text TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_challenges_expires_idx ON app_challenges (expires_at);

CREATE TABLE IF NOT EXISTS app_api_keys (
  key_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL REFERENCES apps(app_id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_api_keys_app_idx ON app_api_keys (app_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS app_admin_audit (
  id BIGSERIAL PRIMARY KEY,
  actor_account TEXT NOT NULL,
  actor_device_id TEXT,
  action TEXT NOT NULL,
  app_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  proof_result JSONB,
  capabilities TEXT[],
  approval_text TEXT,
  approval_signature TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_admin_audit_app_idx ON app_admin_audit (app_id, id DESC);

CREATE TABLE IF NOT EXISTS app_audit (
  id BIGSERIAL PRIMARY KEY,
  app_id TEXT NOT NULL,
  actor_account TEXT NOT NULL,
  actor_device_id TEXT,
  action TEXT NOT NULL,
  revision INTEGER NOT NULL,
  detail JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS app_audit_app_idx ON app_audit (app_id, id DESC);

CREATE TABLE IF NOT EXISTS app_rate_limits (
  bucket_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);

CREATE INDEX IF NOT EXISTS app_rate_limits_expires_idx ON app_rate_limits (expires_at);

CREATE OR REPLACE FUNCTION app_audit_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit rows are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER app_admin_audit_append_only
  BEFORE UPDATE OR DELETE ON app_admin_audit
  FOR EACH ROW EXECUTE FUNCTION app_audit_append_only();

CREATE TRIGGER app_audit_append_only
  BEFORE UPDATE OR DELETE ON app_audit
  FOR EACH ROW EXECUTE FUNCTION app_audit_append_only();
