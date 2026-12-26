ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_account_check;
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_network_check;

ALTER TABLE accounts
  ADD CONSTRAINT accounts_account_check CHECK (account ~ '^0\.0\.(0|[1-9][0-9]*)$');

ALTER TABLE accounts
  ADD CONSTRAINT accounts_network_check CHECK (network = 'mainnet');
