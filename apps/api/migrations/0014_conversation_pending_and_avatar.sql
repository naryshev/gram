-- Store group pending member invites and group avatar data URLs on the server.
CREATE TABLE IF NOT EXISTS conversation_pending_members (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  account TEXT NOT NULL CHECK (account ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  invited_by TEXT NOT NULL CHECK (invited_by ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, account)
);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS avatar TEXT;

-- Max decoded size is 40 KiB (40,960 bytes) -> 54,616 base64 chars + <=23-char
-- data:image/(jpeg|png|webp);base64, prefix = 54,639 chars (capped at 55,000).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'conversations_avatar_length_check'
      AND conrelid = 'conversations'::regclass
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_avatar_length_check
      CHECK (avatar IS NULL OR char_length(avatar) <= 55000) NOT VALID;
  END IF;
END $$;

ALTER TABLE conversations
  VALIDATE CONSTRAINT conversations_avatar_length_check;
