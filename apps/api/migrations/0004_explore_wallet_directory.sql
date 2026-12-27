CREATE TABLE IF NOT EXISTS wallet_directory (
  account TEXT PRIMARY KEY CHECK (account ~ '^0\.0\.(0|[1-9][0-9]*)$'),
  handle TEXT,
  avatar_url TEXT,
  hbar_balance_tinybar TEXT,
  nft_token_ids TEXT[] NOT NULL DEFAULT '{}',
  is_contract BOOLEAN NOT NULL DEFAULT false,
  last_active_at TIMESTAMPTZ,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wallet_directory_handle_lower_pattern_idx
  ON wallet_directory (lower(handle) text_pattern_ops);

CREATE INDEX IF NOT EXISTS wallet_directory_last_active_account_idx
  ON wallet_directory (last_active_at DESC NULLS LAST, account ASC);

CREATE INDEX IF NOT EXISTS wallet_directory_nft_token_ids_gin_idx
  ON wallet_directory USING GIN (nft_token_ids);

ALTER TABLE servers
  ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS servers_public_created_id_idx
  ON servers (created_at DESC, id ASC)
  WHERE is_public = true;
