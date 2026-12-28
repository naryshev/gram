-- Instagram-style friend / message requests with an optional intro message.
CREATE TABLE IF NOT EXISTS friend_requests (
  id TEXT PRIMARY KEY,
  from_account TEXT NOT NULL,
  to_account TEXT NOT NULL,
  intro_message TEXT,
  status TEXT NOT NULL,
  conversation_id TEXT REFERENCES conversations(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT friend_requests_intro_message_len
    CHECK (intro_message IS NULL OR char_length(intro_message) <= 500),
  CONSTRAINT friend_requests_status_check
    CHECK (status IN ('pending', 'accepted', 'declined')),
  CONSTRAINT friend_requests_not_self
    CHECK (from_account <> to_account)
);

-- At most one pending request per direction.
CREATE UNIQUE INDEX IF NOT EXISTS friend_requests_pending_pair_uidx
  ON friend_requests (from_account, to_account)
  WHERE status = 'pending';

-- At most one accepted friendship per unordered pair (either direction).
CREATE UNIQUE INDEX IF NOT EXISTS friend_requests_accepted_pair_uidx
  ON friend_requests (LEAST(from_account, to_account), GREATEST(from_account, to_account))
  WHERE status = 'accepted';

CREATE INDEX IF NOT EXISTS friend_requests_to_status_created_idx
  ON friend_requests (to_account, status, created_at DESC);

CREATE INDEX IF NOT EXISTS friend_requests_from_status_created_idx
  ON friend_requests (from_account, status, created_at DESC);
