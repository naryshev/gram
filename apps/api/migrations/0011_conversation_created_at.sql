-- GET /v1/conversations needs a creation time; conversations had none.
-- Backfill existing rows from the Postgres relay topic's created_at, then the
-- earliest cached message consensus time, then the migration time.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;

UPDATE conversations AS c
SET created_at = rt.created_at
FROM relay_topics AS rt
WHERE rt.topic_id = c.topic_id
  AND c.created_at IS NULL;

UPDATE conversations AS c
SET created_at = to_timestamp(first_msg.consensus_ts::double precision)
FROM (
  SELECT DISTINCT ON (topic_id) topic_id, consensus_ts
  FROM hcs_cache
  WHERE consensus_ts ~ '^[0-9]+(\.[0-9]+)?$'
  ORDER BY topic_id, sequence ASC
) AS first_msg
WHERE first_msg.topic_id = c.topic_id
  AND c.created_at IS NULL;

UPDATE conversations
SET created_at = now()
WHERE created_at IS NULL;

ALTER TABLE conversations
  ALTER COLUMN created_at SET DEFAULT now(),
  ALTER COLUMN created_at SET NOT NULL;
