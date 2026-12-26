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

## Backend

Done:

- Shared `/v1` Zod request/response schemas and typed client scaffold in `packages/api-client` (auth, devices/directory, keypackages including claim-batch, conversations/messages, blobs, push, WebSocket, should-have servers).
- BE-1 scaffold: Fastify + Zod type provider, Pino redaction, `/healthz`, OpenAPI at `/v1/openapi.json`, Drizzle schema + SQL migrations for §10.9 tables plus auth challenges and refresh tokens, `docker-compose.yml` (Postgres + MinIO).
- BE-2: device-key Ed25519 challenge/response, JWT access (15 min) and refresh (7 d), single-use challenge consumption, rejection of non-active/revoked devices.
- Eng review fixes: production `JWT_SECRET` hardening, JWT issuer/audience/`sub` checks, and Postgres-free unit tests for config, JWT, and auth crypto.
- Aligned with spec v0.4.1: `/v1` account fields accept only native `0.0.<num>` on mainnet; `0x…` EVM addresses are `INVALID_ACCOUNT`; blob `purpose` is only `body` | `mls` | `attachment`.

Next:

- BE-3 devices/directory, BE-4 KeyPackages, BE-5 relay.

Blocked:

- None. Spec gaps recorded on the backend PR: `devicePk` REST encoding, auth `exp` format, refresh request shape, and several unspecified success bodies. Auth `nonce` is 22-char unpadded base64url of 16 bytes.
