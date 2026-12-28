ALTER TABLE refresh_tokens
  ADD COLUMN IF NOT EXISTS family_id TEXT,
  ADD COLUMN IF NOT EXISTS replaced_by TEXT;

UPDATE refresh_tokens SET family_id = id WHERE family_id IS NULL;

CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS dm_pair_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS conversations_dm_pair_key_uidx
  ON conversations (dm_pair_key)
  WHERE dm_pair_key IS NOT NULL;

ALTER TABLE blobs
  ADD COLUMN IF NOT EXISTS conversation_id TEXT REFERENCES conversations(id);

CREATE INDEX IF NOT EXISTS blobs_conversation_idx ON blobs (conversation_id);

CREATE INDEX IF NOT EXISTS acl_account_conversation_idx ON acl (account, conversation_id);
