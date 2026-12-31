ALTER TABLE accounts ADD COLUMN IF NOT EXISTS typing_indicators_enabled boolean NOT NULL DEFAULT true;
