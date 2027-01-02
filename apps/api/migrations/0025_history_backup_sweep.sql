-- Upgrade path if 0024 was applied before the sweep grace columns existed.
-- Fresh installs already have these columns from 0024.

ALTER TABLE history_backup_pending_deletes
  ADD COLUMN IF NOT EXISTS state TEXT NOT NULL DEFAULT 'tombstone';
ALTER TABLE history_backup_pending_deletes
  ADD COLUMN IF NOT EXISTS not_before TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE history_backup_pending_deletes
  ADD COLUMN IF NOT EXISTS size INTEGER NOT NULL DEFAULT 0;
ALTER TABLE history_backup_pending_deletes
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'chunk';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'history_backup_pending_deletes_state'
  ) THEN
    ALTER TABLE history_backup_pending_deletes
      ADD CONSTRAINT history_backup_pending_deletes_state CHECK (state IN ('pending', 'tombstone'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'history_backup_pending_deletes_kind'
  ) THEN
    ALTER TABLE history_backup_pending_deletes
      ADD CONSTRAINT history_backup_pending_deletes_kind CHECK (kind IN ('chunk', 'wrapper'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'history_backup_pending_deletes_size'
  ) THEN
    ALTER TABLE history_backup_pending_deletes
      ADD CONSTRAINT history_backup_pending_deletes_size CHECK (size >= 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS history_backup_chunks_object_key_idx
  ON history_backup_chunks (object_key);
CREATE INDEX IF NOT EXISTS history_backup_wrappers_object_key_idx
  ON history_backup_wrappers (object_key);
CREATE INDEX IF NOT EXISTS history_backup_pending_deletes_account_idx
  ON history_backup_pending_deletes (account);
