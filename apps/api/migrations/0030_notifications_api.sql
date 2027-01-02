-- Gram Notifications API v1 (additive tables, behind NOTIFY_API_ENABLED).

CREATE TABLE IF NOT EXISTS notify_admins (
  account TEXT PRIMARY KEY,
  granted_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notify_dapps (
  dapp_id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  name TEXT NOT NULL,
  name_skeleton TEXT NOT NULL,
  domains JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
  sender_class TEXT NOT NULL DEFAULT 'standard' CHECK (sender_class IN ('standard', 'official')),
  signing_key_id TEXT NOT NULL,
  signing_public_key TEXT NOT NULL,
  signing_key_signature TEXT NOT NULL,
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

CREATE UNIQUE INDEX IF NOT EXISTS notify_dapps_live_account_uidx
  ON notify_dapps (account)
  WHERE status IN ('pending', 'approved');

CREATE INDEX IF NOT EXISTS notify_dapps_status_idx
  ON notify_dapps (status, created_at DESC);

CREATE TABLE IF NOT EXISTS notify_challenges (
  challenge_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('register', 'auth_key', 'revoke_all', 'admin_action')),
  dapp_id TEXT,
  account TEXT NOT NULL,
  payload JSONB NOT NULL,
  text TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS notify_challenges_expires_idx
  ON notify_challenges (expires_at);

CREATE TABLE IF NOT EXISTS notify_api_keys (
  key_id TEXT PRIMARY KEY,
  dapp_id TEXT NOT NULL REFERENCES notify_dapps(dapp_id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'notify:send',
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS notify_api_keys_active_dapp_uidx
  ON notify_api_keys (dapp_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS notify_device_keys (
  account TEXT NOT NULL,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, device_id)
);

CREATE TABLE IF NOT EXISTS notify_subscriptions (
  recipient_account TEXT NOT NULL,
  dapp_id TEXT NOT NULL REFERENCES notify_dapps(dapp_id) ON DELETE CASCADE,
  dapp_owner_account TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('request', 'allowed', 'muted', 'unsubscribed')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (recipient_account, dapp_id)
);

CREATE INDEX IF NOT EXISTS notify_subscriptions_tombstone_owner_idx
  ON notify_subscriptions (recipient_account, dapp_owner_account)
  WHERE state = 'unsubscribed';

CREATE TABLE IF NOT EXISTS notify_messages (
  dapp_id TEXT NOT NULL REFERENCES notify_dapps(dapp_id) ON DELETE CASCADE,
  notification_id TEXT NOT NULL,
  recipient_account TEXT NOT NULL,
  box TEXT NOT NULL CHECK (box IN ('inbox', 'requests')),
  silent BOOLEAN NOT NULL DEFAULT false,
  sender_timestamp TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (dapp_id, notification_id)
);

CREATE INDEX IF NOT EXISTS notify_messages_recipient_accepted_idx
  ON notify_messages (recipient_account, accepted_at ASC);

CREATE INDEX IF NOT EXISTS notify_messages_expires_idx
  ON notify_messages (expires_at);

CREATE TABLE IF NOT EXISTS notify_deliveries (
  dapp_id TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  recipient_account TEXT NOT NULL,
  device_id TEXT NOT NULL,
  envelope JSONB NOT NULL,
  acked_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (dapp_id, notification_id, device_id),
  FOREIGN KEY (dapp_id, notification_id) REFERENCES notify_messages(dapp_id, notification_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS notify_deliveries_inbox_idx
  ON notify_deliveries (recipient_account, device_id, accepted_at DESC);

CREATE TABLE IF NOT EXISTS notify_seen_ids (
  dapp_id TEXT NOT NULL REFERENCES notify_dapps(dapp_id) ON DELETE CASCADE,
  notification_id TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (dapp_id, notification_id)
);

CREATE INDEX IF NOT EXISTS notify_seen_ids_expires_idx
  ON notify_seen_ids (expires_at);

CREATE TABLE IF NOT EXISTS notify_idempotency (
  dapp_id TEXT NOT NULL REFERENCES notify_dapps(dapp_id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (dapp_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS notify_idempotency_expires_idx
  ON notify_idempotency (expires_at);

CREATE TABLE IF NOT EXISTS notify_admin_audit (
  id BIGSERIAL PRIMARY KEY,
  actor_account TEXT NOT NULL,
  actor_device_id TEXT,
  action TEXT NOT NULL,
  dapp_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  proof_result JSONB,
  sender_class TEXT,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS notify_admin_audit_created_idx
  ON notify_admin_audit (id DESC);

CREATE TABLE IF NOT EXISTS notify_rate_limits (
  bucket_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);

CREATE INDEX IF NOT EXISTS notify_rate_limits_expires_idx
  ON notify_rate_limits (expires_at);
