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
  domain_check_failures INTEGER NOT NULL DEFAULT 0,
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

DROP TRIGGER IF EXISTS app_admin_audit_append_only ON app_admin_audit;
CREATE OR REPLACE TRIGGER app_admin_audit_append_only
  BEFORE UPDATE OR DELETE ON app_admin_audit
  FOR EACH ROW EXECUTE FUNCTION app_audit_append_only();

DROP TRIGGER IF EXISTS app_audit_append_only ON app_audit;
CREATE OR REPLACE TRIGGER app_audit_append_only
  BEFORE UPDATE OR DELETE ON app_audit
  FOR EACH ROW EXECUTE FUNCTION app_audit_append_only();

DROP TRIGGER IF EXISTS app_admin_audit_no_truncate ON app_admin_audit;
CREATE OR REPLACE TRIGGER app_admin_audit_no_truncate
  BEFORE TRUNCATE ON app_admin_audit
  FOR EACH STATEMENT EXECUTE FUNCTION app_audit_append_only();

DROP TRIGGER IF EXISTS app_audit_no_truncate ON app_audit;
CREATE OR REPLACE TRIGGER app_audit_no_truncate
  BEFORE TRUNCATE ON app_audit
  FOR EACH STATEMENT EXECUTE FUNCTION app_audit_append_only();

CREATE TABLE IF NOT EXISTS app_reverify_state (
  name TEXT PRIMARY KEY,
  last_run_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS app_approved_domains (
  app_id TEXT NOT NULL REFERENCES apps(app_id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (app_id, domain)
);

CREATE UNIQUE INDEX IF NOT EXISTS app_approved_domains_active_uidx
  ON app_approved_domains (domain)
  WHERE active;

CREATE TABLE IF NOT EXISTS app_approved_embed_origins (
  app_id TEXT NOT NULL REFERENCES apps(app_id) ON DELETE CASCADE,
  origin TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (app_id, origin)
);

CREATE UNIQUE INDEX IF NOT EXISTS app_approved_embed_origins_active_uidx
  ON app_approved_embed_origins (origin)
  WHERE active;

CREATE OR REPLACE FUNCTION sync_app_approved_claims() RETURNS trigger AS $$
BEGIN
  DELETE FROM app_approved_domains WHERE app_id = NEW.app_id;
  DELETE FROM app_approved_embed_origins WHERE app_id = NEW.app_id;
  IF NEW.status = 'approved' THEN
    INSERT INTO app_approved_domains (app_id, domain, active)
      SELECT NEW.app_id, value, true FROM jsonb_array_elements_text(NEW.domains);
    INSERT INTO app_approved_embed_origins (app_id, origin, active)
      SELECT NEW.app_id, value, true FROM jsonb_array_elements_text(NEW.embed_origins);
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS apps_sync_approved_claims ON apps;
CREATE OR REPLACE TRIGGER apps_sync_approved_claims
  AFTER INSERT OR UPDATE OF status, domains, embed_origins ON apps
  FOR EACH ROW EXECUTE FUNCTION sync_app_approved_claims();

INSERT INTO app_approved_domains (app_id, domain, active)
  SELECT a.app_id, d.value, true
  FROM apps a CROSS JOIN LATERAL jsonb_array_elements_text(a.domains) d
  WHERE a.status = 'approved'
  ON CONFLICT DO NOTHING;

INSERT INTO app_approved_embed_origins (app_id, origin, active)
  SELECT a.app_id, o.value, true
  FROM apps a CROSS JOIN LATERAL jsonb_array_elements_text(a.embed_origins) o
  WHERE a.status = 'approved'
  ON CONFLICT DO NOTHING;
