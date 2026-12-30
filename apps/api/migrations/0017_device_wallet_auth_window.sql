-- Persistent sign-in via device key: track last wallet auth (30-day absolute cap)
-- and last device auth (14-day idle cap) on active devices.
ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS wallet_auth_at TIMESTAMPTZ DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_auth_at TIMESTAMPTZ DEFAULT now();

UPDATE devices
  SET wallet_auth_at = COALESCE(wallet_auth_at, linked_at, now()),
      last_auth_at = COALESCE(last_auth_at, linked_at, now())
  WHERE status = 'active'
    AND (wallet_auth_at IS NULL OR last_auth_at IS NULL);
