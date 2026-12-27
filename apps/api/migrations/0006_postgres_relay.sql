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
