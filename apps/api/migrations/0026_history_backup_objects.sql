-- One lifecycle row per S3 object. The object key already includes generation.

CREATE TABLE IF NOT EXISTS history_backup_objects (
  account TEXT NOT NULL REFERENCES accounts(account),
  object_key TEXT NOT NULL,
  state TEXT NOT NULL,
  generation INTEGER NOT NULL,
  refcount INTEGER NOT NULL DEFAULT 0,
  reserved_bytes INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  not_before TIMESTAMPTZ NOT NULL DEFAULT now(),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, object_key),
  CONSTRAINT history_backup_objects_state CHECK (state IN ('pending', 'live', 'deleting', 'failed')),
  CONSTRAINT history_backup_objects_generation CHECK (generation >= 1),
  CONSTRAINT history_backup_objects_refcount CHECK (refcount >= 0),
  CONSTRAINT history_backup_objects_reserved_bytes CHECK (reserved_bytes >= 0),
  CONSTRAINT history_backup_objects_kind CHECK (kind IN ('chunk', 'wrapper')),
  CONSTRAINT history_backup_objects_attempts CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS history_backup_objects_sweep_idx
  ON history_backup_objects (state, next_attempt_at);
