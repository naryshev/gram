-- Each upload attempt owns a distinct S3 key. Content-addressed ids stay the API identity.

ALTER TABLE history_backup_objects
  ADD COLUMN IF NOT EXISTS attempt_id TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE history_backup_objects
  ADD COLUMN IF NOT EXISTS content_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS history_backup_objects_content_idx
  ON history_backup_objects (account, content_id, generation);
