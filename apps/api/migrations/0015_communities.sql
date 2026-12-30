-- Communities: build on existing servers/channels/invites tables.
-- Adds community avatar, explicit announcements & general conversation links,
-- admin-only announcement flag on conversations, and auto_approve on invites.

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS avatar TEXT,
  ADD COLUMN IF NOT EXISTS announcements_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS general_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS is_announcement BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE invites
  ADD COLUMN IF NOT EXISTS auto_approve BOOLEAN NOT NULL DEFAULT false;

-- Length constraints matching API validation (40 KiB avatar -> <= 55,000 chars).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'servers_avatar_length_check'
      AND conrelid = 'servers'::regclass
  ) THEN
    ALTER TABLE servers
      ADD CONSTRAINT servers_avatar_length_check
      CHECK (avatar IS NULL OR char_length(avatar) <= 55000) NOT VALID;
  END IF;
END $$;

ALTER TABLE servers
  VALIDATE CONSTRAINT servers_avatar_length_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'servers_description_length_check'
      AND conrelid = 'servers'::regclass
  ) THEN
    ALTER TABLE servers
      ADD CONSTRAINT servers_description_length_check
      CHECK (char_length(description) <= 500) NOT VALID;
  END IF;
END $$;

ALTER TABLE servers
  VALIDATE CONSTRAINT servers_description_length_check;

CREATE INDEX IF NOT EXISTS conversations_server_id_idx
  ON conversations (server_id)
  WHERE server_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS server_members_account_status_idx
  ON server_members (account, status);
