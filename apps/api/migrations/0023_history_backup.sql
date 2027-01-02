-- Encrypted chat history backup. Ciphertext and wrapped keys live in S3.
-- Postgres stores size, created_at, seq, and the content hash. No keys or signatures.

CREATE TABLE IF NOT EXISTS history_backup_accounts (
  account TEXT PRIMARY KEY REFERENCES accounts(account),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  next_seq INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT history_backup_accounts_total_bytes CHECK (total_bytes >= 0),
  CONSTRAINT history_backup_accounts_chunk_count CHECK (chunk_count >= 0),
  CONSTRAINT history_backup_accounts_next_seq CHECK (next_seq >= 1)
);

CREATE TABLE IF NOT EXISTS history_backup_chunks (
  account TEXT NOT NULL REFERENCES accounts(account),
  chunk_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  size INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, chunk_id),
  CONSTRAINT history_backup_chunks_seq CHECK (seq >= 1),
  CONSTRAINT history_backup_chunks_size CHECK (size >= 1 AND size <= 1048576)
);

CREATE UNIQUE INDEX IF NOT EXISTS history_backup_chunks_seq_uidx
  ON history_backup_chunks (account, seq);

CREATE TABLE IF NOT EXISTS history_backup_wrappers (
  account TEXT NOT NULL REFERENCES accounts(account),
  wrapper_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  size INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, wrapper_id),
  CONSTRAINT history_backup_wrappers_seq CHECK (seq >= 1),
  CONSTRAINT history_backup_wrappers_size CHECK (size >= 1 AND size <= 1048576)
);

CREATE TABLE IF NOT EXISTS history_backup_wrap_keys (
  account TEXT NOT NULL REFERENCES accounts(account),
  device_id TEXT NOT NULL,
  wrap_pk TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, device_id),
  CONSTRAINT history_backup_wrap_keys_device_id CHECK (device_id ~ '^[0-9a-f]{16}$')
);

CREATE TABLE IF NOT EXISTS history_backup_pending_deletes (
  object_key TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
