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
- Native `0.0.x` validation and display-only wallet profile metadata for HashPack and other wallets.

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
- Ed25519 hardening: device prepare/register, auth tokens, session access and refresh, legacy wallet signatures and device revocations share strict verification (`apps/api/src/crypto/ed25519.ts`), rejecting small-order and non-canonical keys and using `zip215: false`.
- Eng review fixes: production `JWT_SECRET` hardening, JWT issuer/audience/`sub` checks, and Postgres-free unit tests for config, JWT, and auth crypto.
- Aligned with spec v0.4.1: `/v1` account fields accept only native `0.0.<num>` on mainnet; `0x…` EVM addresses are `INVALID_ACCOUNT`; blob `purpose` is only `body` | `mls` | `attachment`.

- BE-3 devices/directory: prepare/register/revoke, B1–B6 checks, 5-device cap, cryptographic directory reads, fee-sponsored Directory submits.
- BE-4 KeyPackages: PUT, atomic `SKIP LOCKED` claim, last-resort fallback, claim-batch, remaining count; revoke deletes unclaimed packages.
- BE-5/BE-6 relay: `HcsRelay` with FakeLedger locally and a mainnet operator in production; `hcs_cache` pagination; 30 msgs/min; authenticated `/v1/ws` fanout.
- Production default relay is durable `PostgresMessageRelay` on Railway Postgres (`hcs_cache` + `relay_topics`). MLS messages, topics, and directory bindings survive restarts with zero per-message or per-topic HCS fees. Hedera mainnet is used for free Mirror Node wallet identity/signature verification, `/v1/explore/*` discovery, and user-initiated HBAR transfers. Live HCS remains opt-in via `HCS_LIVE=1` with `HEDERA_OPERATOR_ID` and `HEDERA_OPERATOR_KEY`.
- BE-7 blobs: presigned upload/download, purpose caps, 50 MB/day quota, no content logging.
- BE-9 invites: create/get/join, expiry/max uses, pending member queue.
- Solo/empty groups: `POST /v1/groups` and group `POST /v1/topics` accept omitted or empty `members` and always include the authenticated creator as owner. Invite links default to 72 hours, cap at 30 days, return `expiresAt`, and reject expired codes with `410` `"Invite link expired"`. Directory device entries include a privacy-safe `deviceLabel` (client-provided or coarse browser/OS plus optional city/country); raw IPs and full User-Agent strings are never stored.
- Hardening: random auth-test nonces, migrate without forced `NODE_ENV`, explicit `bodyLimit`, CORS for `https://app.usegram.app` + `CORS_ORIGINS`, 429s on challenge and relay.
- PR #10 review: topic/WS authorization, Postgres chunk metadata, scoped atomic idempotency, WS tickets, production FakeLedger/memory-blob fail-fast, atomic blob quota and invite maxUses.
- Explore wallet directory: Postgres `wallet_directory` plus public `GET /v1/explore/wallets`, `GET /v1/explore/wallets/:accountOrHandle`, and `GET /v1/explore/servers`. Servers stay private until `is_public` is set. Display-only handle/avatar/balance/NFT metadata stays on `/v1/explore/*`; `/v1/directory/:account` remains cryptographic identity only. Background Hedera mainnet Mirror Node indexer is gated by `EXPLORE_INDEXER_ENABLED` (off in test/development, on in production unless disabled).
- Friend & message requests: migration `0010_friend_requests.sql` adds `friend_requests`. Authenticated `POST /v1/friend-requests` (optional intro message, max 500 chars, 20/hour per account), `GET /v1/friend-requests` (`{ incoming, outgoing, friends }` for the caller only), `POST /v1/friend-requests/:id/accept` (recipient only; creates/reuses the `dm_pair_key` DM), `POST /v1/friend-requests/:id/decline` (recipient declines or sender cancels), and `DELETE /v1/friends/:account`. A reverse pending request auto-accepts. Pair mutations are serialized with a Postgres advisory lock.
- Conversation listing: migration `0011_conversation_created_at.sql` adds `conversations.created_at` (backfilled from `relay_topics.created_at`, else the first cached message, else migration time). Authenticated `GET /v1/conversations` returns `{ conversations: [{ id, kind, topicId, name, role, members, createdAt, updatedAt }] }` strictly from the caller's `acl` rows, newest-updated first (`updatedAt` is the latest cached message consensus time, falling back to `createdAt`). `name` is the channel name for server channels and `null` otherwise (groups/DMs store no name). Rate limited to 120/min per account. `@gram/api-client` exports `conversationsList()` plus `ConversationSummarySchema` / `ConversationsListResponseSchema`.
- Wallet sign-in v2 (draft): `POST /v1/auth/wallet/challenge` and `POST /v1/auth/wallet/verify` let one Hedera wallet signature both sign in and bind the device (binding v2). Migration `0023_wallet_signin_v2.sql`. Issuance is off unless `WALLET_SIGNIN_V2_ENABLED=true`; the domain is `WALLET_SIGNIN_DOMAIN` (default `app.usegram.app`). Enable only after web and `packages/protocol` verify both v1 and v2 bindings.
- New v2 revocations submitted through `/v1/devices/revoke`, `/v1/devices/revoke-wallet`, `/v1/devices/revoke-self`, `/v1/directory/submit`, or `/v1/devices/register` with `replaceRevokeEnvelope` must be wallet-signed for the exact `WALLET_SIGNIN_DOMAIN`; other signers or domains return 400. They expire five minutes after `issued-at`, matching v2 sign-in, and are rejected if `issued-at` is more than 60 seconds in the future. v1 revocations and already-stored directory history are unchanged.
- Deprecated, still working: `POST /v1/auth/challenge` + `POST /v1/auth/token` (device-key login) and `POST /v1/devices/prepare` + `POST /v1/devices/register` (wallet-signed device link). Legacy register rejects v2 binding text.
- Migration `0018_realtime_indexes_and_receipts.sql` was edited in place before any deploy. Any dev or preview DB that ran an earlier r1 0018 must be reset.

Next:

- BE-8 Web Push, reconciler worker, staging deploy/runbook. Production no longer needs Hedera operator keys unless `HCS_LIVE=1`.

Blocked:

- None. Spec gaps recorded on the backend PR: `devicePk` REST encoding, auth `exp` format, refresh request shape, and several unspecified success bodies. Auth `nonce` is 22-char unpadded base64url of 16 bytes. Production HCS uses `@hiero-ledger/sdk` (the maintained Hedera JS SDK) rather than the frozen `@hashgraph/sdk` name.
