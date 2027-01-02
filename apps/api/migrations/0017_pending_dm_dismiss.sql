-- Recipient-side dismiss for incoming pending DM metadata (hides the waiting row for that recipient only).
ALTER TABLE pending_dms ADD COLUMN IF NOT EXISTS dismissed_at TIMESTAMPTZ;
