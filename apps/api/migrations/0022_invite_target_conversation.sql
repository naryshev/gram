-- Optional community invite target: an attached group or General in the same community.
ALTER TABLE invites ADD COLUMN IF NOT EXISTS target_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL;
