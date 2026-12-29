-- Add optional sanitized display name on conversations (used for groups).
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS name TEXT;

-- PostgreSQL counts code points; the application limit of 100 UTF-16 code units
-- is at least as strict. NULL (unset) names satisfy the CHECK.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'conversations_name_length_check'
      AND conrelid = 'conversations'::regclass
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_name_length_check
      CHECK (char_length(name) <= 100) NOT VALID;
  END IF;
END $$;

ALTER TABLE conversations
  VALIDATE CONSTRAINT conversations_name_length_check;
