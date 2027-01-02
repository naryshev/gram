-- Wrappers are server-side slots. Replacing a slot swaps the live object in one transaction.

ALTER TABLE history_backup_wrappers
  ADD COLUMN IF NOT EXISTS slot TEXT NOT NULL DEFAULT '';

UPDATE history_backup_wrappers
SET slot = wrapper_id
WHERE slot = '';

ALTER TABLE history_backup_wrappers
  DROP CONSTRAINT IF EXISTS history_backup_wrappers_pkey;

ALTER TABLE history_backup_wrappers
  ADD CONSTRAINT history_backup_wrappers_pkey PRIMARY KEY (account, slot);

CREATE UNIQUE INDEX IF NOT EXISTS history_backup_wrappers_id_uidx
  ON history_backup_wrappers (account, wrapper_id);
