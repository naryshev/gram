ALTER TABLE refresh_tokens
  ADD COLUMN IF NOT EXISTS family_id TEXT,
  ADD COLUMN IF NOT EXISTS replaced_by TEXT;

UPDATE refresh_tokens SET family_id = id WHERE family_id IS NULL;

CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens (family_id);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS dm_pair_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS conversations_dm_pair_key_uidx
  ON conversations (dm_pair_key)
  WHERE dm_pair_key IS NOT NULL;

ALTER TABLE blobs
  ADD COLUMN IF NOT EXISTS conversation_id TEXT REFERENCES conversations(id);

CREATE INDEX IF NOT EXISTS blobs_conversation_idx ON blobs (conversation_id);

CREATE INDEX IF NOT EXISTS acl_account_conversation_idx ON acl (account, conversation_id);

-- Backfill canonical dm_pair_key for legacy two-party DMs.
-- Format matches dmPairKey(): lexicographic min(account) || ':' || max(account),
-- using COLLATE "C" so ASCII account ids order the same way as JavaScript.
-- If duplicate legacy DMs share a pair, only the lowest conversation id is keyed
-- so the partial unique index cannot fail. Safe to rerun.
WITH pairs AS (
  SELECT
    c.id,
    MIN(a.account COLLATE "C") AS left_account,
    MAX(a.account COLLATE "C") AS right_account,
    COUNT(DISTINCT a.account) AS member_count
  FROM conversations c
  INNER JOIN acl a ON a.conversation_id = c.id
  WHERE c.kind = 'dm'
    AND c.dm_pair_key IS NULL
  GROUP BY c.id
),
eligible AS (
  SELECT
    id,
    left_account || ':' || right_account AS pair_key
  FROM pairs
  WHERE member_count = 2
    AND left_account <> right_account
),
ranked AS (
  SELECT
    id,
    pair_key,
    ROW_NUMBER() OVER (PARTITION BY pair_key ORDER BY id) AS rn
  FROM eligible
)
UPDATE conversations AS c
SET dm_pair_key = ranked.pair_key
FROM ranked
WHERE c.id = ranked.id
  AND ranked.rn = 1
  AND c.dm_pair_key IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM conversations AS other
    WHERE other.dm_pair_key = ranked.pair_key
  );
