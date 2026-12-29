-- Add optional sanitized display name on conversations (used for groups).
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS name TEXT;
