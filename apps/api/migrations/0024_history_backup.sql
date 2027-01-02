-- Encrypted chat history backup. #108 owns migration 0023, so this is 0024.
-- Ciphertext and wrapped keys live in S3. Postgres stores size, created_at,
-- seq, key id, and the content hash. Wrap-key signatures are stored opaquely.

CREATE TABLE IF NOT EXISTS history_backup_accounts (
  account TEXT PRIMARY KEY REFERENCES accounts(account),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  generation INTEGER NOT NULL DEFAULT 1,
  total_bytes BIGINT NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  wrapper_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT history_backup_accounts_generation CHECK (generation >= 1),
  CONSTRAINT history_backup_accounts_total_bytes CHECK (total_bytes >= 0),
  CONSTRAINT history_backup_accounts_chunk_count CHECK (chunk_count >= 0),
  CONSTRAINT history_backup_accounts_wrapper_count CHECK (wrapper_count >= 0)
);

CREATE TABLE IF NOT EXISTS history_backup_chunks (
  account TEXT NOT NULL REFERENCES accounts(account),
  chunk_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  size INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, chunk_id),
  CONSTRAINT history_backup_chunks_key_id CHECK (key_id ~ '^[0-9a-f]{32}$'),
  CONSTRAINT history_backup_chunks_seq CHECK (seq >= 1),
  CONSTRAINT history_backup_chunks_size CHECK (size >= 1 AND size <= 1048576)
);

CREATE UNIQUE INDEX IF NOT EXISTS history_backup_chunks_epoch_seq_uidx
  ON history_backup_chunks (account, key_id, seq);

CREATE INDEX IF NOT EXISTS history_backup_chunks_object_key_idx
  ON history_backup_chunks (object_key);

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

CREATE INDEX IF NOT EXISTS history_backup_wrappers_object_key_idx
  ON history_backup_wrappers (object_key);

CREATE TABLE IF NOT EXISTS history_backup_wrap_keys (
  account TEXT NOT NULL REFERENCES accounts(account),
  device_id TEXT NOT NULL,
  wrap_pk TEXT NOT NULL,
  wrap_sig TEXT NOT NULL,
  key_id TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, device_id),
  CONSTRAINT history_backup_wrap_keys_device_id CHECK (device_id ~ '^[0-9a-f]{16}$'),
  CONSTRAINT history_backup_wrap_keys_key_id CHECK (key_id ~ '^[0-9a-f]{32}$')
);

CREATE TABLE IF NOT EXISTS history_backup_pending_deletes (
  object_key TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'tombstone',
  not_before TIMESTAMPTZ NOT NULL DEFAULT now(),
  size INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'chunk',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT history_backup_pending_deletes_attempts CHECK (attempts >= 0),
  CONSTRAINT history_backup_pending_deletes_state CHECK (state IN ('pending', 'tombstone')),
  CONSTRAINT history_backup_pending_deletes_kind CHECK (kind IN ('chunk', 'wrapper')),
  CONSTRAINT history_backup_pending_deletes_size CHECK (size >= 0)
);

CREATE INDEX IF NOT EXISTS history_backup_pending_deletes_account_idx
  ON history_backup_pending_deletes (account);
