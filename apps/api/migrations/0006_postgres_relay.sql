CREATE SEQUENCE IF NOT EXISTS relay_topic_num_seq START WITH 1000000;

CREATE TABLE IF NOT EXISTS relay_topics (
  topic_id TEXT PRIMARY KEY,
  memo TEXT NOT NULL DEFAULT '',
  next_seq BIGINT NOT NULL DEFAULT 0,
  is_directory BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS relay_topics_directory_uidx
  ON relay_topics (is_directory)
  WHERE is_directory = true;

INSERT INTO relay_topics (topic_id, memo, next_seq, is_directory)
SELECT
  topics.topic_id,
  '',
  COALESCE(MAX(hcs_cache.sequence), 0),
  false
FROM (
  SELECT topic_id FROM conversations
  UNION
  SELECT inbox_topic FROM devices WHERE inbox_topic IS NOT NULL
  UNION
  SELECT dir_topic FROM devices WHERE dir_topic IS NOT NULL
  UNION
  SELECT inbox_topic FROM device_prepares
  UNION
  SELECT topic_id FROM hcs_cache
  UNION
  SELECT value FROM relay_state WHERE key = 'directory_topic'
) AS topics
LEFT JOIN hcs_cache ON hcs_cache.topic_id = topics.topic_id
WHERE topics.topic_id IS NOT NULL
  AND topics.topic_id <> ''
GROUP BY topics.topic_id
ON CONFLICT (topic_id) DO NOTHING;

UPDATE relay_topics
SET is_directory = true
WHERE topic_id = (
  SELECT value
  FROM relay_state
  WHERE key = 'directory_topic'
  LIMIT 1
);

SELECT setval(
  'relay_topic_num_seq',
  GREATEST(
    999999,
    COALESCE(
      (
        SELECT MAX(substring(topic_id FROM 5)::BIGINT)
        FROM relay_topics
        WHERE topic_id ~ '^0\.0\.(0|[1-9][0-9]*)$'
      ),
      0
    )
  ),
  true
);
