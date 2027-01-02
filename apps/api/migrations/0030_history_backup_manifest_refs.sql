-- Track chunk ids referenced by the current manifest so GC cannot delete an appended chunk.

CREATE TABLE IF NOT EXISTS history_backup_manifest_refs (
  account TEXT NOT NULL REFERENCES accounts (account),
  generation INTEGER NOT NULL,
  chunk_id TEXT NOT NULL,
  PRIMARY KEY (account, generation, chunk_id)
);
