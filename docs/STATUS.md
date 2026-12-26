# Status

## Crypto

Done:

- Monorepo skeleton and `@gram/protocol`, rebased onto spec v0.3.3 (`92a0f4d`). PR #1 head `82aebc0`.
- Day-1 ts-mls spike: functional path, Node and Chrome 500-leaf and 2,500-leaf benchmarks. **GO.** See `docs/perf-500.md`.
- Q10 ratchet-tree classification, KeyStore-wrapped state, and `(account, device-id)` binding.

Next:

- Production `CryptoEngine`.

Blocked:

- Nothing on the protocol contract for the other streams, once PR #1 merges.

## Client

Done:

- CL-1 scaffold in `apps/web`: React + Vite + TypeScript, §14.3.1 theme, routing, Beta banner.
- Mainnet Beta: WalletConnect via `@hashgraph/hedera-wallet-connect`, live mirror balances and account checks, wallet-signed HBAR transfers, and serverless HCS messaging with `@gram/protocol` envelopes and `@gram/crypto` MLS.
- Native `0.0.x` validation and display-only wallet profile metadata for HashPack, Kabila, and other wallets.

- Groups (≤ 500 accounts), servers/channels, `/i/:code` invite pending + admin approval, Devices screen with wallet-signed `KEY_REVOKE`, and the encrypted attachment UI seam (8 MB cap; honest notice when `VITE_GRAM_BLOB_ENDPOINT` is unset).

Next:

- Set `VITE_REOWN_PROJECT_ID`, `VITE_GRAM_DIRECTORY_TOPIC`, and `VITE_GRAM_BLOB_ENDPOINT` on the Vercel project for `app.usegram.app`.

Blocked:

- Live wallet pairing needs a Reown project ID in the deployment environment.
