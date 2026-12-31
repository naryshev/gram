-- Stable per-browser installation id (not a secret, never used for auth).
-- Re-linking the same installation replaces its previous device instead of adding one.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS installation_id TEXT;
ALTER TABLE devices ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE device_prepares ADD COLUMN IF NOT EXISTS installation_id TEXT;
CREATE INDEX IF NOT EXISTS devices_account_installation_idx ON devices (account, installation_id);

-- Single-use wallet challenges for listing/revoking devices without an active device token
-- (e.g. when the 5-device cap blocks linking or as a sign-out revoke fallback).
CREATE TABLE IF NOT EXISTS device_manage_challenges (
  nonce TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  action TEXT NOT NULL,
  device_id TEXT,
  text TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
