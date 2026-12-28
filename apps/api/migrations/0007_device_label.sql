ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS device_label TEXT;

ALTER TABLE device_prepares
  ADD COLUMN IF NOT EXISTS device_label TEXT;
