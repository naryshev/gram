-- 0018: realtime hot-path index and minimal per-member conversation receipts.

CREATE INDEX IF NOT EXISTS devices_inbox_topic_idx
  ON devices (inbox_topic)
  WHERE inbox_topic IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversation_receipts (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  delivered_seq BIGINT NOT NULL DEFAULT 0 CHECK (delivered_seq >= 0),
  seen_seq BIGINT NOT NULL DEFAULT 0 CHECK (seen_seq >= 0),
  opaque_marker TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, account)
);
