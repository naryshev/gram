-- Optional community invite target: an attached group or General in the same community.
-- Deleting the target group deletes its targeted invites (C4).
ALTER TABLE invites ADD COLUMN IF NOT EXISTS target_conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE;

-- Pending rows created by redeeming a targeted invite, so revoking that invite can drop them (C2).
ALTER TABLE conversation_pending_members ADD COLUMN IF NOT EXISTS invite_code TEXT REFERENCES invites(code) ON DELETE SET NULL;

-- True only for an explicit add by a conversation owner or admin.
ALTER TABLE conversation_pending_members ADD COLUMN IF NOT EXISTS admin_added BOOLEAN NOT NULL DEFAULT false;

-- Server-side record of removal from a group (B2).
CREATE TABLE IF NOT EXISTS conversation_removals (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  removed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, account)
);

-- Server-side record of a community kick (B2). Voluntary leave is not recorded.
CREATE TABLE IF NOT EXISTS server_removals (
  server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  account TEXT NOT NULL,
  removed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, account)
);

-- Indexes for the foreign keys and removal lookups.
-- Removal lookups by (conversation_id/server_id, account) use the primary keys.
CREATE INDEX IF NOT EXISTS invites_target_conversation_id_idx ON invites (target_conversation_id);
CREATE INDEX IF NOT EXISTS conversation_pending_members_invite_code_idx ON conversation_pending_members (invite_code);
CREATE INDEX IF NOT EXISTS conversation_removals_account_idx ON conversation_removals (account);
CREATE INDEX IF NOT EXISTS server_removals_account_idx ON server_removals (account);
