ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS revoke_envelope TEXT,
  ADD COLUMN IF NOT EXISTS revoked_consensus_ts TEXT;
