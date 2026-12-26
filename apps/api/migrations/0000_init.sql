CREATE TABLE IF NOT EXISTS accounts (
  account TEXT PRIMARY KEY CHECK (account ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  network TEXT NOT NULL CHECK (network = 'mainnet'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS devices (
  account TEXT NOT NULL REFERENCES accounts(account),
  device_id TEXT NOT NULL,
  device_pk TEXT NOT NULL,
  inbox_topic TEXT,
  label TEXT,
  status TEXT NOT NULL,
  linked_seq BIGINT,
  revoked_seq BIGINT,
  PRIMARY KEY (account, device_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS devices_device_pk_uidx ON devices (device_pk);

CREATE TABLE IF NOT EXISTS key_packages (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  device_id TEXT NOT NULL,
  blob TEXT NOT NULL,
  last_resort BOOLEAN NOT NULL DEFAULT false,
  claimed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  server_id TEXT,
  channel_id TEXT,
  created_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS acl (
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  account TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (conversation_id, account)
);

CREATE TABLE IF NOT EXISTS device_conversations (
  account TEXT NOT NULL,
  device_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  PRIMARY KEY (account, device_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT,
  owner TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES servers(id),
  name TEXT NOT NULL,
  conversation_id TEXT REFERENCES conversations(id),
  is_private BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS server_members (
  server_id TEXT NOT NULL REFERENCES servers(id),
  account TEXT NOT NULL,
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (server_id, account)
);

CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  server_id TEXT NOT NULL REFERENCES servers(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS blobs (
  id TEXT PRIMARY KEY,
  uploader TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 1),
  sha256 TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('body', 'mls', 'attachment')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS push_subs (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  keys JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS hcs_cache (
  topic_id TEXT NOT NULL,
  sequence BIGINT NOT NULL,
  consensus_ts TEXT NOT NULL,
  payload BYTEA NOT NULL,
  PRIMARY KEY (topic_id, sequence)
);

CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_challenges (
  nonce TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  device_pk TEXT NOT NULL,
  text TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  device_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
