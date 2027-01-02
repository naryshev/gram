-- Per-account chat-list state so deletes, clears, read/unread, mute and settings
-- made on one device show on every device of the same wallet.
-- Account-scoped: one row per (account, thread). Never shared with other members.
CREATE TABLE IF NOT EXISTS account_chat_threads (
  account TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  hidden_at TIMESTAMPTZ,
  cleared_up_to_seq BIGINT NOT NULL DEFAULT 0,
  marked_unread BOOLEAN NOT NULL DEFAULT FALSE,
  read_up_to INTEGER,
  muted BOOLEAN,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account, thread_key),
  CONSTRAINT account_chat_threads_thread_key_len CHECK (char_length(thread_key) BETWEEN 1 AND 160),
  CONSTRAINT account_chat_threads_cleared_seq CHECK (cleared_up_to_seq >= 0),
  CONSTRAINT account_chat_threads_read_up_to CHECK (read_up_to IS NULL OR read_up_to >= 0)
);

-- Allow-listed client settings only (booleans and "standard"/"hd"). No secrets or keys.
CREATE TABLE IF NOT EXISTS account_client_settings (
  account TEXT PRIMARY KEY,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT account_client_settings_object CHECK (jsonb_typeof(settings) = 'object'),
  CONSTRAINT account_client_settings_size CHECK (octet_length(settings::text) <= 1024)
);
