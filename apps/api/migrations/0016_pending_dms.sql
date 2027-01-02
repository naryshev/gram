-- Metadata-only pending DM records for recipients not yet on Gram (no message content).
CREATE TABLE IF NOT EXISTS pending_dms (
  id TEXT PRIMARY KEY,
  sender_account TEXT NOT NULL CHECK (sender_account ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  recipient_account TEXT NOT NULL CHECK (recipient_account ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  message_count INTEGER NOT NULL CHECK (message_count >= 1),
  first_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  flushed_at TIMESTAMPTZ,
  CHECK (sender_account <> recipient_account),
  UNIQUE (sender_account, recipient_account)
);

CREATE INDEX IF NOT EXISTS pending_dms_expires_at_idx
  ON pending_dms (expires_at);

CREATE INDEX IF NOT EXISTS pending_dms_recipient_active_idx
  ON pending_dms (recipient_account, expires_at)
  WHERE flushed_at IS NULL;

CREATE INDEX IF NOT EXISTS pending_dms_sender_active_idx
  ON pending_dms (sender_account, expires_at)
  WHERE flushed_at IS NULL;

-- Per-sender daily pending-DM quota counter (UTC YYYY-MM-DD).
CREATE TABLE IF NOT EXISTS pending_dm_daily_usage (
  sender_account TEXT NOT NULL CHECK (sender_account ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  PRIMARY KEY (sender_account, day)
);
