ALTER TABLE servers
  ALTER COLUMN is_public SET DEFAULT false;

-- Previous default treated existing servers as public without an explicit opt-in.
UPDATE servers SET is_public = false;
