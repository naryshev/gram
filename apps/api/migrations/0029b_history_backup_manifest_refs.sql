-- Track chunk ids referenced by the current manifest so GC cannot delete an appended chunk.
-- Generation 0 is a legacy-protect sentinel. The server cannot read encrypted manifests,
-- so every chunk stored before this table existed is refused by per-chunk DELETE and GC.
-- An owner's full-backup DELETE still removes those chunks and their refs.

CREATE TABLE IF NOT EXISTS history_backup_manifest_refs (
  account TEXT NOT NULL REFERENCES accounts (account),
  generation INTEGER NOT NULL,
  chunk_id TEXT NOT NULL,
  PRIMARY KEY (account, generation, chunk_id)
);

INSERT INTO history_backup_manifest_refs (account, generation, chunk_id)
SELECT account, 0, chunk_id
FROM history_backup_chunks
ON CONFLICT DO NOTHING;
