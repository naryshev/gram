-- 0018: realtime hot-path index and minimal per-member conversation receipts.

CREATE INDEX IF NOT EXISTS devices_inbox_topic_idx
  ON devices (inbox_topic)
  WHERE inbox_topic IS NOT NULL;

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS read_receipts_enabled BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE IF NOT EXISTS conversation_receipts (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  delivered_seq BIGINT NOT NULL DEFAULT 0 CHECK (delivered_seq >= 0),
  -- NULL when the account has disabled read receipts.
  seen_seq BIGINT DEFAULT 0 CHECK (seen_seq IS NULL OR seen_seq >= 0),
  opaque_marker TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT date_trunc('minute', NOW()),
  PRIMARY KEY (conversation_id, account),
  CONSTRAINT conversation_receipts_acl_fk
    FOREIGN KEY (conversation_id, account)
    REFERENCES acl (conversation_id, account)
    ON DELETE CASCADE,
  CONSTRAINT conversation_receipts_opaque_marker_length_check
    CHECK (opaque_marker IS NULL OR char_length(opaque_marker) <= 512),
  CONSTRAINT conversation_receipts_seen_delivered_check
    CHECK (seen_seq IS NULL OR seen_seq <= delivered_seq)
);

CREATE INDEX IF NOT EXISTS conversation_receipts_account_idx
  ON conversation_receipts (account);
