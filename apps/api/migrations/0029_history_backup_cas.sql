-- Manifest slots use a revision for compare-and-swap. Identical wrapper bytes may live in two slots.

ALTER TABLE history_backup_wrappers
  ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1;

ALTER TABLE history_backup_wrappers
  DROP CONSTRAINT IF EXISTS history_backup_wrappers_revision;

ALTER TABLE history_backup_wrappers
  ADD CONSTRAINT history_backup_wrappers_revision CHECK (revision >= 1);

DROP INDEX IF EXISTS history_backup_wrappers_id_uidx;

CREATE INDEX IF NOT EXISTS history_backup_wrappers_id_idx
  ON history_backup_wrappers (account, wrapper_id);

-- Chunk ids referenced by the current manifest. GC cannot delete an appended chunk.
CREATE TABLE IF NOT EXISTS history_backup_manifest_refs (
  account TEXT NOT NULL REFERENCES accounts (account),
  generation INTEGER NOT NULL,
  chunk_id TEXT NOT NULL,
  PRIMARY KEY (account, generation, chunk_id)
);
