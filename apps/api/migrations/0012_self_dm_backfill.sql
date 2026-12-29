-- Schema-only: add a nullable hidden_at marker to conversations.
-- GET /v1/conversations excludes rows where hidden_at IS NOT NULL.
--
-- This migration deliberately does NOT convert or hide any existing rows.
-- One-member kind='group' rows with server_id/channel_id NULL can be Saved Notes
-- phantoms, but they can equally be legitimate solo groups or one-member server
-- channels (#general) created by the web client via POST /v1/groups, and the
-- server cannot tell them apart. Any hiding must come from an explicit, reviewed
-- list of conversation ids.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
