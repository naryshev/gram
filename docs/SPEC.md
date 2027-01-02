# gram — Technical Spec (MVP, 1-week build)

> **Product:** gram · **Repo:** [naryshev/gram](https://github.com/naryshev/gram) · **npm scope:** `@gram/*` · **Owner:** Daniel Naryshev · **Spec version:** 0.4.2 · **Written:** 2026-12-09 (Wed) · **Revised:** 2027-01-01 — v0.4.2 wallet-locked chat history backup (D7 reversal). v0.4.1 wallet profile customizations shown by default (changelog below). v0.4.0 was mainnet, `0.0.x`-only accounts, `app.usegram.app`, and HashPack profile display. v0.3.9 was the visual theme and design system. v0.3.8 was the PR #2 round-3 rules. v0.3.7 was the PR #2 round-2 rules. v0.3.6 was the first PR #2 security rules. v0.3.5 was the Chrome rerun and heap budget. v0.3.4 was canonical string escapes, the unfrozen AppMessage codec, and the PR #1 name record. v0.3.3 was the ratchet-tree reference and Day-1 spike. v0.3.2 was the wire freezes. v0.3.1 fixed the example device-id and inline-only directory envelopes. v0.3 (2026-12-10) was the coordinator amendments. v0.2 (2026-12-09) was Daniel's review (naming, 500-member groups, any Hedera wallet, multi-device).
> **Separate product from Hashpop.** Own repo, own package scope, own Hedera accounts/topics.
> **Audience:** four AI coding agents working in parallel — **Crypto, Chain, Client, Backend** (named teammates) — plus the existing **Eng** agent, which handles review and testing. **This document is the shared contract.** If code and spec disagree, the spec wins until a *Contract Change PR* (§12.3) amends it.

> ⚠️ **Security status:** nothing in this repo is audited. Do **not** market it as "secure", "private" or "end-to-end encrypted" to the public until an independent professional security audit/cryptographic review is done (§17). The app UI must show a "Beta — unaudited" banner.

### Changelog

**v0.4.2 — 2027-01-01.** Reverses D7's "new devices see only post-link messages" rule. Gram adds a wallet-locked encrypted chat history backup. The backup key is random. A signature wrapper is created only when two wallet signatures of `gram: history-backup v1` match. Otherwise a new device uses device handoff or a recovery code. Details: `docs/history-backup.md`.

**v0.4.1 — 2026-12-26.** Profile customizations from any standard Hedera wallet (HashPack, Blade, and others) are enabled and displayed by default when present. They remain display-only metadata shown alongside the verified `0.0.x` account ID, and they never replace cryptographic identity checks (§4.10).

**v0.4.0 — 2026-12-26.** Target network is Hedera **mainnet**, superseding the testnet-only MVP scope. The web app deploys at `https://app.usegram.app`; the landing page is live at `https://usegram.app`. Account IDs are native Hedera `0.0.<num>` only: UI, `/v1`, and directory bindings reject `0x…` EVM addresses. Wallets connect through Hedera WalletConnect (HashPack, Blade, and others). HashPack profile customizations (display name, avatar/PFP, and other profile metadata) are fetched and rendered when present, with fallback to the `0.0.x` account ID; that metadata is untrusted and display-only and never replaces cryptographic `0.0.x` identity checks (§4.2, §4.10).

**v0.3.9 — 2026-12-26.** Client UI adopts the Gram brand theme from Daniel's landing page (`index.html`, `usegram.app`): Gabarito and Figtree, the sunrise / telegraph-wire color tokens, and the chat chrome in §14.3.1. CL-1 implements that subsection.

**v0.3.8 — 2026-12-10 (Eng, PR #2 round 3).** `VerifiedDevice` is flat: `{network, account, deviceId, signaturePublicKey}`. `KeyStore.putKey` returns `Promise<boolean>` (`true` if this call created the key, `false` if one already existed). A group's network is read from the local member's own leaf credential inside the group state (the `DeviceRef` network), not from process-global or in-memory side state, and it survives export/import; every verified leaf must match it; no new extension field. `zeroDetachedKey` may be called only on a key package that was never attached to a group. Deferred to PR #3: `process` idempotent by `(topicId, lastSeq)`; the API rejects `ratchetTreeExtension: true`; a golden vector for the wrapped-state header.

**v0.3.7 — 2026-12-10 (Eng, PR #2 round 2).** `asOf` for a ledger message is the latest Directory sequence whose consensus timestamp is ≤ that message's last-chunk timestamp, passed explicitly per call (not global state); a message sent before a revocation still verifies if processed later. Commits and application messages are checked against the sender's leaf in the pre-commit tree; a sender revoked as of `asOf` is always rejected. `authService` checks every leaf on Welcome join and only changed or added leaves on later commits. The §6.1 Welcome field is the only ratchet-tree carriage (no MLS `ratchet_tree` extension); builders switch to by-reference near the inline cap instead of failing. Groups pin one network at creation. A revoked key stays bound and can never be rebound. Joiners accept revoked-but-not-yet-removed leaves, ignore their traffic, and any admin may Remove them. `VerifiedDevice` and `DirectoryResolver` are public; `DeviceRef.network` is required; `process(topicId, LedgerMessage)` is the only inbound entry point. Wrapped MLS state AAD is `version byte ‖ UTF-8 "gram/mls-state/v1"`. `putKey` is atomic create-if-absent. Restored `ClientState` holds private keys and must never be copied or persisted unwrapped.

**v0.3.6 — 2026-12-10 (Eng, PR #2 review).** Verifiers recompute `device-id` as the first 8 bytes of SHA-256(raw device signing key), 16 lowercase hex, and reject mismatches; the binding's Hedera network is compared with the identity; device references and leaf matches are the exact triple `(account, network, device-id)`. `KeyStore` adds `getKey`/`putKey` for non-extractable `CryptoKey`s; the wrapping key is created once, single-flight, never from import, and never stored as raw bytes; wrapped state has a version byte and AAD; plaintext is zeroed after use. `activeDevices` takes one directory sequence, shared by every binding check in a group operation. MLS decode is strict (no trailing bytes). Commits, proposals, and application messages are `PrivateMessage` only; public commits and proposals are rejected. `CryptoEngine.process()` is the only inbound path and enforces kind-vs-content, private-only, and strict decode. Messages from a revoked device are rejected from the revocation's directory position, before Remove. Rebinding a key to another identity, and identity changes in leaf updates, are rejected. A ratchet-tree reference whose size exceeds 8 MB is `invalid` and rejected; a Welcome carries the tree inline or by reference, never both, and by reference only when inline would exceed limits. Plaintext state codecs and private KeyPackages are not exported from a package root. CI audit is `pnpm audit --prod`.

**v0.3.5 — 2026-12-10.** Chrome rerun is **GO** (headless Chrome 157, same 4-core host): 500 leaves commit 0.36 s / process 0.11 s; 2,500 leaves commit 7.0 s / process 0.54 s / join 0.21 s; encrypt/decrypt < 0.3 ms; ts-mls bundle 157 KB minified / 44 KB gzip. Peak JS heap budget is ≤ 512 MB at 500 leaves and ≤ 1.5 GB at 2,500 leaves. Measured Chrome peak after a 2,500-leaf run was 5.2 GB (over budget). CR-10 profiles that heap and is non-blocking.

**v0.3.4 — 2026-12-10.** `KEY_BINDING`/`KEY_REVOKE` string escaping is minimal: only `"`, `\`, and newline are escaped, as `\"`, `\\`, and `\n`; no `\u` sequences and no escaped `/`. The `ctl` op list and the `AppMessage` codec are not frozen in the MVP protocol package (only the `AppMessage` type is exported); a later amendment will define the codec with additive optional fields allowed and a size cap on `edit.body`. `docs/CONTRACT-CHANGES.md` records the interface names frozen at the PR #1 merge.

**v0.3.3 — 2026-12-10.** Welcome ratchet tree is by-reference only when the field is exactly `0x01 ‖ sha256[32] ‖ u32be size ‖ 22-char unpadded base64url blobId` (59 bytes); anything else is an inline TLS tree. Real ts-mls trees start with an MLS variable-length integer (`0x42`, `0x48`, `0x80` observed), never `0x01`, and are not a 4-byte length prefix. A test vector must prove a real tree is not read as a reference (`docs/crypto-decisions.md`). Day-1 Node spike is **GO** (Node 22, 4 cores: 500 leaves commit 0.60 s / process 0.20 s / join 0.12 s; 2,500 leaves 9.3 s / 1.4 s / 0.55 s; largest Welcome 957 KB). Appendix B is not needed. The Chrome rerun and bundle size were still outstanding in this revision; both are recorded GO in v0.3.5 (`docs/perf-500.md`, PR #2).

**v0.3.2 — 2026-12-10 (PR #1 review).** Wire freezes: canonical `KEY_BINDING`/`KEY_REVOKE` JSON (re-encode and require byte equality; reject BOM, whitespace, reordered keys, non-canonical numbers, unnecessary `\u` escapes) with a 6140-byte key-body cap; empty inline bodies invalid for every kind; `blobId` exactly 22 unpadded base64url characters and blob size 0 invalid; pointer `sha256` is raw 32 bytes in the binary envelope and unpadded base64url only in JSON/REST; Hedera entity-id numbers capped at int64; a `[firstSeq, lastSeq]` span may include other messages' chunks (span length ≠ chunk count) and sequence numbers must be safe integers; the 4-byte header is unauthenticated so the MLS engine checks kind against MLS content type; off-chain blobs are verified (length + sha256) before use; `device-id` is exactly 16 lowercase hex characters (`139e3940e64b5491`); device-signed revoke uses `signerDeviceId` (§6.1), not `by: device:<id>`; Backend owns `/v1` request/response schemas, due Day 2.

**v0.3.1 — 2026-12-10.** Example `device-id` in §4.3 and §4.9 is `139e3940e64b5491` (exactly 16 lowercase hex chars, the first 16 hex digits of SHA-256 of the printed device key). `KEY_BINDING` and `KEY_REVOKE` are inline-only on the Directory topic: they must fit the inline chunk limit, are never off-chain pointers or blobs, receivers reject any pointer form, and they have no blob `purpose` string.

**v0.3 — 2026-12-10 (coordinator).**
1. **Blob caps, two tiers.** Message-body overflow blobs ≤ 256 KB. MLS control blobs (commits, Welcomes, ratchet trees, proposals) and attachment files ≤ 8 MB each.
2. **Gap detection** counts contiguity over raw HCS chunk sequence numbers before reassembly. `LedgerMessage` exposes `firstSeq` and `lastSeq`; `messageId` remains `lastSeq` (§6.1).
3. **Wallet golden vectors** in `packages/protocol/vectors/wallets` are authored by Chain via PR, approved by Crypto as directory owner, reviewed by Eng.
4. **Wire encoding.** All binary fields on the wire, including envelope signature fields, are base64url without padding. The wallet adapter normalizes wallet output (standard base64 or hex) to b64url at the adapter boundary; verifiers accept only b64url.
5. **Scaffolding.** Crypto lands the monorepo skeleton (pnpm + turborepo, `@gram/*`) and the protocol package (envelope codec + types) first. Chain owns `FakeLedger` and the ledger-side §11.3 interfaces.

---

## 0. TL;DR (key design choices)

1. **Identity:** the Hedera wallet key is *only* used to sign a one-time human-readable `hedera_signMessage` that authorizes a **device-held Ed25519 signing key**. Wallets never expose private keys, so we never try to derive encryption keys from the wallet. **Any Hedera wallet** that speaks Hedera WalletConnect `hedera_signMessage` works (HashPack, Blade, …) — per-wallet signature-format differences are covered by golden vectors (§4.8). The only accepted account form is native Hedera **`0.0.<num>`**. `0x…` EVM addresses are rejected in the UI, the API, and directory bindings (§4.2). Display name, avatar, and other profile fields from any standard Hedera wallet are shown by default when present, and they never replace the cryptographic `0.0.x` identity (§4.10). **Multi-device:** each device the wallet signs into gets its own device key and its own wallet-signed binding in the public **Directory HCS topic** (cap 5 per account); each device is its own MLS leaf. The deployment network is Hedera **mainnet**. The web app is `https://app.usegram.app`; the landing page is `https://usegram.app`.
2. **Crypto:** **MLS (RFC 9420) via `ts-mls`**, cipher suite `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (id 1), for **both** 1:1 and groups up to **500 accounts** (a DM is a 2-account MLS group; because each device is a leaf, up to **2,500 leaves**). This gives forward secrecy, post-compromise security and add/remove with key rotation from one code path. The Day-1 Node spike and the Chrome rerun are both **GO** on time and bundle size (§8.6). Appendix B is not the MVP path. Peak JS heap at 2,500 leaves is over budget (CR-10). Suite id lives in every envelope → upgrade path to X-Wing (post-quantum hybrid) suites.
3. **Transport:** every conversation (DM, group, server channel set) = one **HCS topic** used as an ordered, tamper-evident, append-only log of encrypted envelopes. HCS gives the total order MLS needs for commits. Messages ≤ 1024 B/chunk; ≤ 6 chunks inline; larger bodies go **off-chain** with a SHA-256 pointer on-chain. Two blob caps (§10.5): message-body overflow ≤ **256 KB**; MLS control blobs (commits, Welcomes, ratchet trees, proposals) and attachment files ≤ **8 MB** each.
4. **Who pays/submits:** a **Relay** in the backend holds the topic `submitKey`, pays HCS fees, rate-limits, and hides the sender's account from the public ledger (payer = relay). Users never get a wallet pop-up per message. Relay can censor/delay but cannot read or forge (MLS signatures).
5. **Stack:** TypeScript everywhere; pnpm + turborepo monorepo; React + Vite web client; Fastify + Postgres + S3-compatible blob store backend; versioned `/v1` REST+WebSocket API that becomes the public dapp API/SDK.

---

## 1. Research findings (verified 2026-12-09)

Each row was checked against the linked source or the npm registry on the date above. "Judgment" = our engineering call, not a quoted fact.

| # | Fact | Consequence for design | Source |
|---|------|------------------------|--------|
| F1 | Hedera keys are **ECDSA secp256k1** (docs: "recommended for all new accounts") or **Ed25519** ("supported, not recommended for new development"). Both have wallet support in HashPack. Keys can also be KeyLists/threshold. Mirror node returns `key: {_type: "ED25519" or "ECDSA_SECP256K1", key: hex}` (confirmed live on testnet; the mainnet mirror uses the same account-key shape). | Must support **both** key types. Reject accounts whose key is a KeyList/threshold in MVP. The product network is **mainnet** (§4.2, D4). | [Keys & Signatures](https://docs.hedera.com/learn/core-concepts/keys), [Mirror REST](https://docs.hedera.com/reference/rest-api) |
| F2 | WalletConnect Hedera RPC has `hedera_signMessage`: wallet signs `"\x19Hedera Signed Message:\n" + len(message) + message` with the account key and returns a base64 **SignatureMap**. The Hedera RPC standard is "still under review". Wallets do not return private keys. | Design around `signMessage` only. Keep signed text **ASCII-only** (the prefix uses `message.length`, which is UTF-16 length in JS). Wallet output may be standard base64 or hex; the wallet adapter normalizes it to unpadded base64url before anything else sees it. Verifiers accept only b64url (§6). | [Reown Hedera RPC](https://docs.reown.com/advanced/multichain/rpc-reference/hedera-rpc), [utils.ts `prefixMessageToSign` / `verifyMessageSignature`](https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/shared/utils.ts) |
| F3 | HashPack's WalletConnect docs list "Sign Message" among supported methods (also Topic Submit, Topic Create, Transfer, …). A Hedera blog post describes multiple Hedera wallets collaborating on WalletConnect integrations. **Not verified:** the exact bytes each wallet (HashPack, Blade, …) signs and how each returns the `SignatureMap` (prefix, length field, base64 vs. plain message, ECDSA recovery-id handling). | Wallet UX for link-device = one sign-message prompt. Because the RPC spec is "still under review" (F2), **assume wallets may differ**: keep the signed text ASCII and in a fixed format, and build **per-wallet golden vectors** (§4.8). | [HashPack WalletConnect docs](https://docs.hashpack.app/dapp-developers/walletconnect), [Hedera blog on wallet WalletConnect integrations](https://hedera.com/blog/wallets-on-hedera-collaborate-to-launch-walletconnect-integrations/) |
| F4 | HCS: **max message 1024 bytes**; SDK auto-chunks (`setChunkSize` default 1024, `setMaxChunks` default **20**); mirror node returns each chunk with `chunk_info {initial_transaction_id, number, total}`. Whole transaction limit **6,144 bytes** incl. signatures. Memo is public. Anyone can submit to a topic without a `submitKey`; with a `submitKey` that key must sign. | Envelope budget; chunk reassembly in Chain pkg; `submitKey` = relay key on conversation topics. | [Submit a message](https://docs.hedera.com/native/consensus/submit-message), [ConsensusSubmitMessage proto](https://docs.hedera.com/reference/protobuf/consensus/consensussubmitmessage), [Transactions](https://docs.hedera.com/native/transactions), [List topic messages](https://docs.hedera.com/api-reference/topics/list-topic-messages-by-id) |
| F5 | Fees (USD, "low-end estimate"): ConsensusSubmitMessage **$0.0008** (fee table) — the SDK page says baseline **$0.0001**; ConsensusCreateTopic **$0.01**; topics with **custom fees** $0.05 per submit / $2.00 to create. Docs recommend `setCustomFeeLimits` always. | Budget at $0.0008/chunk until measured on **mainnet** by Chain agent. Do **not** use custom-fee topics in MVP. | [Fees](https://docs.hedera.com/hedera/networks/mainnet/fees), [Submit a message](https://docs.hedera.com/native/consensus/submit-message), [HIP-991](https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-991.md) |
| F6 | Mirror node REST: `GET /api/v1/topics/{id}/messages` (+ `/{sequence_number}`, `/{consensusTimestamp}`), public mainnet throttled **50 rps / IP**. gRPC (`mainnet.mirrornode.hedera.com:443`, testnet/previewnet equivalents) throttled 100 rps; **max 5 concurrent subscriptions per connection**. Legacy `hcs.*:5600` endpoints are being phased out. | Browser = REST polling or backend WebSocket. Backend = SDK `TopicMessageQuery` / REST for reconciliation. Never one gRPC sub per topic at scale. | [Topics REST](https://docs.hedera.com/reference/rest-api/topics), [REST overview](https://docs.hedera.com/reference/rest-api), [HCS gRPC API](https://docs.hedera.com/reference/hcs-api) |
| F7 | **SDK package naming:** the JS SDK now publishes as **`@hiero-ledger/sdk` 2.91.0** (modified 2026-11-09); the legacy name `@hashgraph/sdk` is stuck at 2.81.0 (2026-03-13). `@hashgraph/hedera-wallet-connect` **2.1.3** (2026-04-14) depends on `@hiero-ledger/sdk` **2.79.0 (exact)**, `@reown/appkit ^1.8.10`, `@reown/walletkit ^1.2.8`, ethers ^6.13.5. | Use `@hiero-ledger/sdk`; force a single version via pnpm `overrides` (avoid duplicate `PublicKey` classes). Pin `@reown/appkit@1.8.x` — **latest is 2.0.0 (2026-12-08), outside the wallet-connect peer range**. Treat wallet-connect as slightly stale → Day-1 spike. | npm registry (checked), [hedera-wallet-connect](https://github.com/hashgraph/hedera-wallet-connect), [hiero-sdk-js](https://github.com/hiero-ledger/hiero-sdk-js) |
| F8 | `DAppConnector.signMessage({signerAccountId, message})` exists in `@hashgraph/hedera-wallet-connect`; helper `verifyMessageSignature(message, base64SignatureMap, publicKey)` takes the first `sigPair` (ed25519 or ECDSASecp256k1) and verifies the prefixed message. | Reuse the exact prefix logic; golden-vector test against SDK `PublicKey.verify`. Decode the SignatureMap only after the adapter has normalized it to unpadded base64url (§6); do not pass the wallet's native base64 or hex into verifiers. | [dapp/index.ts](https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/dapp/index.ts), [utils.ts](https://github.com/hashgraph/hedera-wallet-connect/blob/main/src/lib/shared/utils.ts) |
| F9 | **`ts-mls` 2.0.0** (published 2026-11-30; ~64k downloads/week): full RFC 9420 in TypeScript, browser/Node, API `createGroup / createCommit / joinGroup / processMessage / createApplicationMessage / generateKeyPackage`, pluggable `authService` for credentials, suite 1 (X25519/AES-128-GCM/Ed25519) needs no extra crypto deps, X-Wing PQ-hybrid suites available. README: **"has not undergone a formal security audit"**; MIT. Node ≥ 20. | MVP choice with explicit risk acceptance. Spike on Day 1. | [npm](https://www.npmjs.com/package/ts-mls), [GitHub](https://github.com/LukaJCB/ts-mls), [RFC 9420](https://datatracker.ietf.org/doc/html/rfc9420) |
| F10 | `@noble/curves`, `@noble/ciphers`, `@noble/hashes` 2.5.0 (Dec 2026), "audited by independent security firms" (curves README), tens of millions of weekly downloads. | Use for any primitive we need outside MLS (attachment encryption, hashing, Ed25519/secp256k1 verify in browser). **Never hand-roll primitives.** | [noble-curves](https://github.com/paulmillr/noble-curves/), [npm @noble/ciphers](https://www.npmjs.com/package/@noble/ciphers) |
| F11 | OpenMLS (Rust) supports browser WASM via its `js` feature. | Documented alternative / future swap-in behind the same `CryptoEngine` interface. Not for the week. | [OpenMLS book — WASM](https://book.openmls.tech/user_manual/wasm.html) |
| F12 | Judgment (v0.4.2): MLS and device keys are still never derived from the wallet. The history backup key is random. A KEK may be derived from a backup signature only after two signatures match byte for byte. The signature is never sent to the server and is never login authorization. | Device keys stay on-device. The server stores opaque wrapped keys. | `docs/history-backup.md` |

### Verified package versions (npm registry, 2026-12-09) — pin exact versions + lockfile on Day 0

`@hiero-ledger/sdk 2.91.0` (wallet-connect pins 2.79.0 → override) · `@hashgraph/hedera-wallet-connect 2.1.3` · `@reown/appkit 1.8.24` (pin `~1.8`) · `@walletconnect/sign-client 2.26.1` · `ts-mls 2.0.0` · `@noble/curves|ciphers|hashes 2.5.0` · `@hpke/core 1.10.1` · `fastify 5.12.8` · `@fastify/websocket 11.3.8` · `drizzle-orm 0.45.4` · `zod 4.6.7` · `pino 10.4.0` · `web-push 4.0.0` · `@aws-sdk/client-s3 3.1188.0` · `react 19.3.1` · `vite 8.4.2` · `vitest 5.1.2` · `@playwright/test 1.65.2` · `turbo 2.11.14` · `idb 8.0.4` · `@tanstack/react-query 5.108.7` · `zustand 5.1.0` · `typescript 5.9.3` (latest major is 7.0.2; **pin 5.9.x** for the week — toolchain stability, judgment). Node 24.x (box has 24.22.1; ts-mls needs ≥ 20).

---

## 2. Goals and non-goals for the week

### 2.1 Must (MVP "done" = all of these demo-able on **Hedera mainnet** by two real browsers and real wallets, with the app served at `https://app.usegram.app`)
- M1. Connect a Hedera wallet via WalletConnect (HashPack **plus** Blade); link a device (one `signMessage` prompt); see own verified **`0.0.x`** identity. A `0x…` EVM address is rejected. When the connected wallet has a display name or avatar for that account, show it by default; otherwise show the `0.0.x` ID (§4.10).
- M2. **1:1 chat** between two Hedera `0.0.x` accounts: start by account ID, E2EE text messages, live delivery, history from HCS/mirror after reload. Starting a chat with a `0x…` address is rejected.
- M3. **Group chat** (≤ **500 accounts**, ≤ 2,500 device leaves): create, add member(s) (batched), remove member (key rotation: removed member cannot read new messages), leave. Demonstrated manually with a handful of accounts; **500-account scale proven by automated benchmark** (§8.6).
- M4. **Multi-device** (≤ 5 devices per account): link a second device with the wallet; new device joins that account's DMs/groups from the link point on; the new device can restore earlier chat history from the wallet-locked backup (§4.9); revoke a device from any other device of the account or by wallet-signed revocation; revoked device cannot read new messages.
- M5. **Attachments** (≤ 8 MB) encrypted client-side, stored off-chain, pointer in message. Message-body overflow blobs are a separate, smaller cap (≤ 256 KB); MLS control blobs share the 8 MB cap (§10.5).
- M6. Web Push notifications (content-free).
- M7. All envelopes conform to §6 and survive golden-vector tests in all packages.

### 2.2 Should (build if M1–M7 land by end of Day 5)
- S1. **Servers with channels**: a server container (name, channels, roles owner/admin/member), invite links, each channel = an MLS group on its own topic. Server/channel **names are plaintext to the backend in MVP** (§9.3).
- S2. Emoji reactions, replies, edit/delete-for-everyone (as app messages; HCS itself cannot delete).
- S3. Safety-number (identity fingerprint) screen.

### 2.3 Non-goals this week
Mobile apps · live MLS history sync of past epochs · encrypted multi-device self-sync of MLS state · voice/video · federation · public third-party API keys (but `/v1` is designed so they can be added) · EVM-only wallets that do not implement `hedera_signMessage` · `0x…` EVM addresses as chat identities · treating HashPack or other wallet profile metadata as identity · disappearing messages · read receipts/typing indicators · PQ suites · custom-fee topics/monetization · professional audit (required later, §17). Mainnet is the target network (v0.4.0); the unaudited Beta banner and the §17 audit gate still apply. Wallet-locked chat history backup is in scope (v0.4.2, §4.9).

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser — apps/web (Client agent)"]
    UI["React UI"]
    CORE["packages/core — session, conversations, sync"]
    CRY["packages/crypto — MLS (ts-mls), device keys, attachments"]
    CH["packages/chain — wallet, mirror reader"]
    IDB[("IndexedDB (per device/browser profile): wrapped device key, MLS state, message cache")]
    UI --> CORE
    CORE --> CRY
    CORE --> CH
    CRY --> IDB
  end

  WALLET["Any Hedera wallet (HashPack, Blade, …) — holds account key, signs messages only"]
  CH <-->|"WalletConnect: hedera_signMessage"| WALLET

  subgraph Backend["apps/api — Backend agent"]
    API["Fastify REST /v1 + WebSocket"]
    RELAY["Relay: submitKey holder, fee payer, rate limits"]
    IDX["Directory index + reconciler"]
    BLOB[("S3-compatible blob store: attachments and MLS control ≤ 8 MB; message-body overflow ≤ 256 KB")]
    PG[("Postgres: ACL, key packages, servers, push subs, cache")]
    PUSH["Web Push (VAPID)"]
    API --- RELAY
    API --- IDX
    API --- BLOB
    API --- PG
    API --- PUSH
  end

  subgraph Hedera["Hedera mainnet"]
    DIR["Directory topic: key bindings"]
    INBOX["Per-account Inbox topics: Welcomes"]
    CONV["Conversation topics: DM, group, channel"]
    MIRROR["Mirror node: REST + gRPC"]
  end

  CORE <-->|"HTTPS + WS: submit, fanout, blobs, key packages"| API
  RELAY -->|"TopicMessageSubmit"| DIR
  RELAY -->|"TopicMessageSubmit"| INBOX
  RELAY -->|"TopicMessageSubmit"| CONV
  CH -->|"REST poll: backfill and verification"| MIRROR
  IDX -->|"REST and gRPC"| MIRROR
  MIRROR --- DIR
  MIRROR --- INBOX
  MIRROR --- CONV
```

**Trust boundaries (summary):** Browser holds all secrets (device key, MLS state). Wallet holds the Hedera account key. Backend and mirror node are **untrusted for confidentiality**; they are trusted for *availability/ordering hints* only, and the client cross-checks **raw HCS chunk-sequence** continuity (before reassembly, §7.3) against the mirror node.

**Why a relay (and what it costs us):** Hedera wallets require the user to approve every transaction, so "send message = `TopicMessageSubmit` signed by wallet" would mean a wallet pop-up per message (unusable). The relay removes that, hides sender accounts from the public ledger, and gives us spam control — at the cost of centralization (censorship/delay, metadata, funding). A permissionless direct-submit mode is a post-MVP option (Decision D3).

---

## 4. Identity and key model

### 4.1 Key types

| Key | Algorithm | Lives | Purpose |
|-----|-----------|-------|---------|
| **Account key** | Ed25519 *or* ECDSA secp256k1 (F1) | wallet only (any Hedera wallet) | Signs the **link-device binding** and **device revocation** (`hedera_signMessage`). Never touches our code. |
| **Device signing key** (MLS leaf signature key) | Ed25519 | that device's browser IndexedDB, wrapped (see below). **One per device**; never shared or copied between devices. | Signs MLS leaf nodes/KeyPackages/messages; authenticates to the backend. |
| **Device HPKE keys** | X25519 (inside MLS leaf/KeyPackage) | browser (inside MLS state) | MLS encryption; rotated by MLS Update/commit automatically, **no wallet involved**. |
| **Relay key** | Ed25519 or ECDSA | backend secret store | Topic `submitKey`/`adminKey` and fee payer. |

**Local key protection (MVP):** private keys and MLS state are stored in IndexedDB encrypted with an AES-256-GCM **non-extractable WebCrypto `CryptoKey`**. That wrapping key is **generated** non-extractable and stored as a `CryptoKey`, never as raw bytes. Creation is **single-flight** inside a tab (concurrent callers share one in-flight generation). `KeyStore.putKey` is an **atomic create-if-absent** and returns `Promise<boolean>`: `true` if this call created the key, `false` if a key already existed. A tab that loses the race **re-reads and uses the existing key**. `importState` **never creates** a wrapping key; if none is stored, import fails. The wrapped blob starts with a **version byte**. AES-GCM **AAD** is that version byte concatenated with the UTF-8 bytes of `"gram/mls-state/v1"` (`version ‖ "gram/mls-state/v1"`). After use, plaintext buffers are **zeroed**. Restoring state yields a `ClientState` whose signing key and path keys are **aliased into the decoded buffer**. That object contains private keys: it must **never be copied or persisted unwrapped**. `KeyStore` (§11.3) keeps byte `get`/`put` and adds `getKey`/`putKey` for these non-extractable `CryptoKey` objects. This protects against casual disk reads, **not** against XSS or a compromised browser profile (listed in §9.3). Optional passphrase wrapping (Argon2id via `@noble/hashes` `argon2id` or scrypt) = Should.

### 4.2 Account identifier
The only accepted account ID is the native Hedera form **`0.0.<num>`**: shard `0`, realm `0`, and `num` a decimal integer with no leading zeros (except the single digit `0`), capped at **signed int64** `0` … `9223372036854775807`. Example: `0.0.12345`. The CAIP-style credential string is `hedera:<network>:0.0.<num>`, e.g. `hedera:mainnet:0.0.12345` (same account form as HIP-30 `signerAccountId` in F2). This exact ASCII string is the **MLS `basic` credential identity** (UTF-8 bytes). The Gram deployment network is **`mainnet`**.

**Rejected everywhere an account is accepted** — UI inputs, WalletConnect session accounts, `/v1` request and response account fields, `KEY_BINDING` / `KEY_REVOKE` text, directory index rows, MLS credential identities, and group policy account lists:
- any `0x` or `0X` hex string, including a 20-byte EVM address (`0x` plus 40 hex digits) and an EVM alias;
- a long-zero or other alias that is not exactly `0.0.<num>`;
- a shard or realm other than `0`;
- whitespace, checksum decoration, or any other spelling.

There is no conversion from an EVM address to a `0.0.x` account. A rejected value is not looked up, not bound, and not used to start a chat. Topic IDs use the same `0.0.<num>` form and the same int64 cap. The int64 cap also applies to every other Hedera entity id in this spec (topic ids in binding and revocation text, Welcome `topicId`, and `/v1` fields). A component above int64 max is invalid.

### 4.3 Link-device binding (the wallet↔encryption bridge)

**Signed text (exact, ASCII-only, `\n` line endings, no trailing newline):**

```text
gram: link device
v: 1
network: mainnet
account: 0.0.12345
device-id: 139e3940e64b5491
device-signing-key-ed25519: 3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29
inbox-topic: 0.0.67890
dir-topic: 0.0.11111
issued-at: 2026-12-10T18:00:00Z
expires-at: 2027-06-08T18:00:00Z
nonce: 9f2c1d0e5a7b4c3d8e6f1a2b3c4d5e6f

Signing this message links the device key above to your account for messaging. It does not move funds or authorize any transaction.
```

Rules (binding validity, **normative**):
- B1. Text parses exactly as above (strict; unknown/duplicate/reordered fields → invalid). Hex lowercase. `device-id` is **exactly 16 lowercase hex characters** (`[0-9a-f]{16}`), the hex encoding of the **first 8 bytes** of `SHA-256(device-signing-key-ed25519 raw 32 bytes)` (the first 16 hex digits of that digest, and nothing after them). The worked example `139e3940e64b5491` is that value for the printed key. **Verifiers recompute it from the raw key and reject any mismatch** (wrong bytes, wrong length, or wrong case). `signerDeviceId` in a device-signed `KEY_REVOKE` (§6.1) is this same 16-character value. Timestamps UTC ISO-8601 with `Z`. `account`, `inbox-topic`, and `dir-topic` are exactly `0.0.<num>` and int64-capped (§4.2). A `0x…` value in any of those fields makes the binding invalid.
- B2. The Gram deployment network is **`mainnet`**. `network` in the binding must be `mainnet`. It is carried in the binding and **compared with the network inside the credential identity** (`hedera:mainnet:…`, §4.2, §4.6) and with the verifier's deployment. A mismatch is rejected, including a binding whose `network` is `testnet` or `previewnet`. `dir-topic` must also match the deployment. The protocol type still names `testnet` and `previewnet` only so a verifier can recognize and reject those networks.
- B3. Signature verifies over `"\x19Hedera Signed Message:\n" + text.length + text` under the account's **current** mirror-node key (`GET /api/v1/accounts/{id}` → `key._type`). The signature bytes are the decoding of an **unpadded base64url** string (§6); verifiers reject standard base64 (`+`, `/`, `=`) and hex. ED25519: verify over the prefixed bytes. ECDSA_SECP256K1: verify with the same procedure as the SDK's `PublicKey.verify` (Crypto agent **must** generate golden vectors using `@hiero-ledger/sdk` in Node and prove noble-based browser verification matches; we believe ECDSA signs over keccak256 of the prefixed bytes with a compact 64-byte r‖s signature — **verify, don't assume**). KeyList/threshold account keys → reject.
- B4. `issued-at ≤ consensus time of the HCS message + 5 min` and `expires-at > now`. Max lifetime 180 days.
- B5. **Multi-device state machine (replaces the old "newest binding wins" rule).** The Directory topic is an ordered log of `KEY_BINDING` and `KEY_REVOKE` envelopes (§6.1). Process it in HCS sequence order and keep, per `(account, device-id)`, the latest event: a binding makes that device **active**; a valid revocation (wallet-signed, §4.9, or by another active device of the same account) makes it **revoked**. A binding for a `device-id` that is revoked does **not** re-activate it, even if `issued-at` is later (B7). Duplicate binding for an already-active device = refresh (extends expiry if later). Replay of old bindings is defeated by this ordering plus B4.
- B5a. **Cap: 5 active devices per account** (`MAX_DEVICES_PER_ACCOUNT = 5`). A binding that would create a 6th active device is **ignored** by all verifiers (client and backend index) — the user must revoke one first. Ties at the boundary are resolved by HCS sequence.
- B6. If the account later rotates its Hedera key, bindings fail B3 → fail closed; user re-links.
- B7. **One key, one identity, including after revocation.** Registering a device signing key that is already bound to a different identity — a different account, network, or `device-id` — is **rejected**. A **revoked** key still counts as bound: it can **never** be rebound to any identity, including the one it had. The user generates a new device key. The identity triple is `(account, network, device-id)`. Device references carry that triple, and leaf matching is exact on it (§4.6, §11.3 `DeviceRef`).

### 4.4 Registration flow

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant C as Client (crypto+core)
  participant W as Hedera wallet
  participant A as API/Relay
  participant H as Hedera (Directory + Inbox)
  U->>C: Connect wallet
  C->>W: WalletConnect pairing
  W-->>C: accountId, network
  C->>C: reject unless accountId is 0.0.<num> and network is mainnet (§4.2)
  C->>C: fetch account key type from the mainnet mirror node (REST)
  C->>C: generate Ed25519 device key (store wrapped in IndexedDB)
  C->>A: POST /v1/devices/prepare {account, devicePk}
  A->>H: create Inbox topic (submitKey=relay)
  A-->>C: {inboxTopic, dirTopic, template text}
  C->>W: hedera_signMessage(text)
  W-->>C: SignatureMap (wallet-native: standard base64 or hex)
  C->>C: wallet adapter normalizes sig to unpadded base64url (§6); verify locally (B1-B5)
  C->>A: POST /v1/devices/register {text, sig (b64url), keyType}
  A->>A: re-verify using mirror key
  A->>H: submit KEY_BINDING envelope to Directory topic
  A-->>C: {sequence, consensusTimestamp}
  C->>A: auth via device-key challenge (no wallet needed again)
  C->>A: PUT /v1/keypackages (batch of 20 + 1 last-resort)
```

After linking, **the wallet is not needed for messaging**; it is needed again only to link another device or to sign a device revocation from a device that is not itself active (§4.9).

### 4.5 Authenticating to the backend
Device-key challenge/response → short-lived JWT (§10.1). The backend accepts a device only if it is an **active device** of that account in its directory index (not revoked, not expired, §4.9).

### 4.6 Credential validation inside MLS (`authService`)
Every MLS leaf must satisfy: credential type `basic`; identity = `hedera:<net>:<acct>/dev:<device-id>` (ASCII; the Gram deployment requires `<net>` = `mainnet`; `<acct>` is exactly `0.0.<num>` (§4.2); `device-id` is exactly 16 lowercase hex characters, the first 8 bytes of SHA-256 of the leaf signature key, §4.3). A credential whose account is a `0x…` EVM address, or whose network is not `mainnet`, is rejected. **Leaf match is exact on the triple `(account, network, device-id)`:** the leaf signature key equals the device signing key in an ACTIVE binding for that triple, and the binding's `network` equals `<net>` in the identity. **`asOf` is an explicit argument on every call** (`activeDevices(account, asOf)`, §11.3). It is never process-global mutable state. For a ledger message, `asOf` is the latest Directory-topic sequence number whose **consensus timestamp is ≤ the consensus timestamp of that message's last chunk**. A message sent before a revocation still verifies against that earlier directory position even if the client processes it after the revocation. All binding checks for that one message use the same `asOf`. `authService` verifies **every leaf when joining from a Welcome**, and on later commits verifies **only the leaves that commit changed or added**. An MLS Update that **changes the credential identity** is rejected. A commit or application message is checked against the **sender's leaf in the pre-commit tree**; if that sender is revoked as of `asOf`, the message is rejected in all cases. Commits/Welcomes containing a leaf that fails the binding check are rejected. Implement via ts-mls's pluggable `authService` (replace `unsafeTestingAuthenticationService`). KeyPackage lifetime ≤ 30 days. Groups are **single-network**. The network is **derived from the group state itself**: the local member's own leaf credential identity, which is that leaf's `DeviceRef` network. It is not stored in process-global or in-memory side state, and it is not a new extension field. Export/import of wrapped state must preserve it, because it lives in that leaf. Every verified leaf's network must equal it. A device bound to another network is rejected (§8.1).

### 4.7 Safety number
`SHA-256("gram/safety/v1" ‖ sort(accountA‖devicesA, accountB‖devicesB))` where `devicesX` = concatenation of the sorted active device signing keys of account X, rendered as 12 groups of 5 digits; shown in the contact screen. Lets users detect a malicious directory/relay substituting keys. It changes when either account adds or revokes a device, so the UI shows "safety number changed — a device was added/removed" (expected) rather than a silent change.

### 4.8 Wallet compatibility and per-wallet golden vectors (D6)

**Scope:** any wallet that exposes a Hedera account (`0.0.x`) through **Hedera WalletConnect** and implements `hedera_signMessage` — HashPack, Blade and others. HashPack remains fully supported. The connector accepts a session only when the returned account is exactly `0.0.<num>` on **mainnet** (§4.2). A wallet that returns a `0x…` EVM address is rejected with a clear error; Gram does not translate that address. Wallets that only speak Ethereum JSON-RPC are out of scope. Profile display for any standard Hedera wallet is §4.10 and is separate from this signature check.

**Why this needs care:** the Hedera RPC spec is "still under review" (F2). Wallets can differ in: (a) whether the `message` parameter is treated as plain text or base64; (b) the exact prefix and the length field (characters vs. UTF-8 bytes); (c) the `SignatureMap` encoding (single vs. multiple `sigPair`s, key-prefix bytes); (d) ECDSA: 64-byte `r‖s` vs. 65-byte `r‖s‖v`, and whether a keccak256 hash is applied. We **do not assume**; we measure.

**Design that minimizes wallet variance**
- The signed texts (§4.3 link, §4.9 revoke) are **ASCII-only**, fixed field order, `\n` endings, no trailing newline, ≤ 600 bytes → character length = byte length, no Unicode normalization issues.
- Verification is **strict**: accept only signatures that verify against the account's mirror-node key under a **known scheme**. Schemes are tried in a fixed order and the matched scheme is recorded:
  1. `hedera-prefix`: `"\x19Hedera Signed Message:\n" + len + text` (canonical, F2).
  2. Any additional scheme is added **only** after a captured real-wallet vector proves it and the Crypto + Chain agents agree in `docs/wallet-compat.md` (contract change, §12.3). Never add "try everything" fallbacks that weaken domain separation; the signed text itself carries the `gram: …` header and `network`/`dir-topic` (B2).
- If a wallet cannot sign our text at all, the UI shows "This wallet isn't supported yet" with the list of verified wallets; no silent downgrade.

**Golden vectors per wallet (normative test asset)** — `packages/protocol/vectors/wallets/<wallet>/<keytype>.json`:
`{ wallet, walletVersion, platform (extension|mobile|desktop), network, account, accountKeyType (ED25519|ECDSA_SECP256K1), accountPublicKeyHex, signedText, walletSignatureEncoding ("base64" or "hex"), walletSignature (wallet-native bytes as returned), signatureMapB64url (unpadded base64url; the only form verifiers accept), expectedScheme, capturedAt, capturedBy }`
- Capture **real** signatures from each wallet on **mainnet** (manual step by the Chain agent; needs a human with the wallet installed): at least HashPack, Blade × {Ed25519 account, ECDSA account} where the wallet supports the key type. The vector `network` is `mainnet` and `account` is `0.0.<num>`. `walletSignature` is the wallet's native output; `signatureMapB64url` is that output after the adapter normalization in §6. CI feeds verifiers only `signatureMapB64url`.
- **Ownership:** Chain **authors** these files via PR. Crypto **approves** as directory owner (CODEOWNERS on `packages/protocol/vectors/wallets/`). Eng **reviews**. This directory is the exception to "Crypto authors every file in `packages/protocol`" (§11.2, §12.1). A wallet-vector PR does not require every consuming agent's approval (§12.3).
- CI runs every vector through both the Node (SDK) and browser (noble) verification paths. A wallet with no vectors is listed as **"untested"**, not "supported".
- `TestWallet` in `test-kit` gains a `scheme` option so simulated wallets can reproduce each recorded variant. Its `signMessage` returns unpadded base64url, matching the adapter boundary.

### 4.9 Multi-device (D7)

**Model.** Each device = one browser profile / installed app instance where the user logs in with their wallet. Each device generates its **own** Ed25519 device signing key and gets its **own wallet-signed binding** in the Directory topic. Each device is its **own MLS leaf** in every DM/group the account belongs to. `device-id` (§4.3) identifies the device; `device-label` (e.g. "Chrome on laptop") is local-only metadata stored by the backend for the Devices screen, never on HCS.

**Limits.** `MAX_DEVICES_PER_ACCOUNT = 5` (B5a). Group size 500 counts **accounts**, so a group can have up to **2,500 leaves** (§8.5).

**Linking a new device (second, third, …)**
1. New device: connect wallet → generate device key → `POST /v1/devices/prepare` → wallet signs the §4.3 text (one prompt) → `POST /v1/devices/register` → relay publishes `KEY_BINDING`.
2. Backend checks the cap **before** publishing (rejects with `DEVICE_LIMIT_REACHED` if 5 active). Because the Directory topic is permissionless (anyone can submit), clients and the index **also** enforce B5a independently — the backend check is UX, the verifiers' check is authoritative.
3. Existing devices of the account see the Directory update (WS `{"type":"dir"}`) and show "New device linked: <label> — if this wasn't you, revoke it". They then run the **device-sync** step below.

**Device-sync (adding a new device's leaf to all the account's conversations)** — normative:
- Trigger: Directory shows a newly active device `D_new` of account `A`.
- For **every** conversation where `A` has at least one active leaf: an authorized committer (below) commits `Add(D_new's KeyPackage)`. One commit may batch several device adds.
- **Authorized committers for adding `D_new`:** (1) any other active device of `A`, (2) an owner/admin of the group. Rule: clients accept an Add of a leaf whose credential account is `A` **iff** the committer is (1) or (2). This lets a user's own devices add their new device to DMs (where there is no "admin") without letting a stranger add leaves for someone else.
- If no authorized committer is online, the new device stays "pending" in that conversation (UI: "Waiting for one of your other devices or a group admin to be online"). **Known limitation L13.**
- MLS still cannot read past epochs. **History restore** uses a random backup key (`docs/history-backup.md`). A new device tries device handoff first, with no wallet prompt. A signature unlock happens only after the user taps Restore or enables backup.

**Revoking a device**
Two ways, both end in a `KEY_REVOKE` envelope in the Directory topic:
- **By wallet:** the user signs the revocation text below with `hedera_signMessage` (works even if all devices are lost).
- **By another active device of the same account:** that device signs the revocation with its **device Ed25519 key**. The envelope JSON uses `by: "device"` and `signerDeviceId` set to that device's `device-id` (exactly 16 lowercase hex characters, §4.3 and §6.1). Verifiers check the signer device was **active at the revocation's Directory sequence**.

Revocation text (wallet-signed variant; ASCII, `\n` endings, no trailing newline):

```text
gram: revoke device
v: 1
network: mainnet
account: 0.0.12345
device-id: 139e3940e64b5491
device-signing-key-ed25519: 3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29
dir-topic: 0.0.11111
issued-at: 2026-12-11T18:00:00Z
nonce: 1a2b3c4d5e6f70819f2c1d0e5a7b4c3d

Signing this message revokes the device above. It does not move funds or authorize any transaction.
```

(The device-signed variant uses the same text; the envelope records the signing device — §6.1.) `account` and `dir-topic` are exactly `0.0.<num>`, and `network` is `mainnet` (§4.2, B2). A `0x…` value makes the revocation invalid.

**Effect of revocation (normative):**
1. Directory: device becomes revoked (B5). Backend immediately invalidates that device's JWTs/refresh tokens and deletes its unclaimed KeyPackages.
2. **Messages, by `asOf`.** A commit or application message is checked against the sender's leaf in the **pre-commit** tree. If that sender is revoked as of the message's `asOf` (§4.6), honest clients **reject** it in all cases, even if the Remove commit has not landed yet. A message whose last-chunk timestamp is **before** the revocation still verifies.
3. **MLS Remove, next.** For every conversation where the revoked device has a leaf, an authorized committer commits `Remove(revoked leaf)`. Authorized committers are any **remaining active device of the same account**, or **any admin client** (a joiner who is an admin may issue this Remove). That rotates the epoch, so the revoked device cannot decrypt later messages. Until Remove lands, the revoked device may still decrypt epochs it already holds → **L13**. **Joiners accept** a tree that still contains revoked-but-not-yet-removed leaves, **ignore traffic from those leaves**, and show "device revoked".
4. Account with **zero** active devices left (all revoked / lost): nothing can be removed by "another device"; a group admin can remove all of that account's leaves, or the user re-links a device with the wallet and an admin re-adds it.

**Self-removal / leave** of a whole account from a group = remove **all** leaves of that account (batched in one commit).

### 4.10 Wallet profile display (any standard Hedera wallet)

Standard Hedera wallets connect through WalletConnect (§4.8). Separately, if the user has set account or profile customizations in that wallet — HashPack, Blade, or another standard Hedera wallet — Gram **fetches and renders** those customizations. Display is **on by default** when a display name, avatar/PFP, or other profile metadata is present. HashPack's Profile API is one documented source; the same display-only rule applies to equivalent metadata from any other standard Hedera wallet.

HashPack documents a Profile API ([User Profiles](https://docs.hashpack.app/dapp-developers/user-profiles)):

- Single account: `POST https://api.hashpack.app/user-profile/get` with `{ "accountId": "0.0.<num>", "network": "mainnet" }`.
- Several accounts: `POST https://api.hashpack.app/user-profile/get-multiple` with `{ "accountIds": ["0.0.<num>", …], "network": "mainnet" }`.

Fields Gram may render when present: `username.name` (HashPack username, an HNS name), `profilePicture.thumbUrl` (PFP), and `bio`. Other response fields (contacts, NFT folders, theme, currency, social handles) are not Gram identity and are not required UI.

Rules:
- Look up a profile only by a validated `0.0.<num>` account on `mainnet`. Never send a `0x…` address to this API.
- If the profile is missing, the request fails, a field is empty, or the image URL fails to load, the UI falls back to the **`0.0.x` account ID** (and a neutral avatar placeholder). The account ID stays visible wherever identity matters: own-account header, DM start, member list, and safety-number screen.
- Profile metadata is **untrusted and display-only**. It is not signed by the account key for Gram, not stored in `KEY_BINDING` / `KEY_REVOKE`, not part of the MLS credential, and not an input to `authService`, directory verification, or safety numbers. A display name or avatar never substitutes for cryptographic `0.0.x` identity verification.
- Starting a DM, adding a member, and every `/v1` account field still require the `0.0.x` ID. A wallet username is not an address.
- Render a PFP only as an image from an `https` URL. Do not execute profile text as HTML. A failed or non-`https` image falls back to the placeholder.
- HashPack, Blade, and other standard Hedera wallets are all in scope. When a wallet exposes profile customizations, Gram shows them by default next to the verified `0.0.x` ID. When a wallet exposes none, Gram shows the `0.0.x` ID.
- The client performs the fetch. The backend does not treat wallet profile data as an account record. A lookup can tell the profile source which `0.0.x` accounts Gram asked about (§9.1).

---

## 5. What goes on HCS vs. off-chain

### 5.1 Topics

| Topic | Count | `submitKey` | `adminKey` | Memo (public, ≤ 100 B) | Contents |
|-------|-------|-------------|-----------|------------------------|----------|
| **Directory** | 1 per network/deployment | **none** (permissionless; entries self-authenticating via wallet signature, or a signature by an active device of the same account for revocations, + B5) | relay (so we can fix mistakes; Decision D9) | `gram/1 dir` | `KEY_BINDING` and `KEY_REVOKE`, **inline-only** (§6.1); no blob |
| **Inbox** | 1 per linked **device** | relay | relay | `gram/1 inbox` | `MLS_WELCOME` envelopes addressed to that device (each device has its own KeyPackages) |
| **Conversation** | 1 per DM / group / channel | relay | relay | `gram/1 conv` | `MLS_APP`, `MLS_COMMIT` envelopes |

Memos carry **no names, account IDs or device IDs**. Topic creation costs ≈ $0.01 each (F5) — a 1:1 DM between two single-device accounts costs the relay 1 conversation-topic create + 2 inbox-topic creates (if not already created) + submits. Inbox topics are created once per device and reused.

### 5.2 On-chain vs off-chain

| Item | Where | Why |
|------|-------|-----|
| Wallet↔device binding and device revocation (`KEY_BINDING`, `KEY_REVOKE`) | **HCS Directory, inline only** (≤ 6 chunks, ≤ 6,144 B). Never an off-chain pointer or blob. No `purpose` string. Receivers reject pointer form (§6.1). | Public, tamper-evident, verifiable by anyone against the account key; no trust in our backend needed. |
| MLS Welcome (invite) | **HCS Inbox** (off-chain MLS control blob ≤ **8 MB** + SHA-256 pointer when it would exceed 6 chunks — the normal case for large groups, §8.5) | Decentralized delivery to a known per-device topic. |
| MLS Commit / Application messages | **HCS Conversation topic** | Total order (needed for MLS commits), durable history from mirror node. |
| MLS KeyPackages (single-use, ~hundreds of bytes each) | **Backend** (`/v1/keypackages`) | Single-use semantics need a server; cheap; integrity is protected because each KeyPackage is signed by a bound device key (server can withhold/replay but not forge). |
| MLS ratchet tree for big groups, oversize Welcomes/Commits/proposals | **Backend blob** (`purpose: "mls"`, ≤ **8 MB**) + `sha256` in envelope | HCS 1 KB/chunk limit (F4); > 6 chunks ⇒ off-chain (§6.1). |
| Message-body overflow (`MLS_APP` that does not fit inline) | **Backend blob** (`purpose: "body"`, ≤ **256 KB**) + `sha256` in envelope | Same off-chain pointer; smaller cap than MLS control blobs (§10.5). |
| Attachments (ciphertext) | **Backend blob store** (`purpose: "attachment"`, ≤ **8 MB**) | Size. Key + hash travel inside the E2EE message. |
| Server/channel names, roles (MVP) | **Backend DB (plaintext)** | Time. Known privacy limit L7 (§9.3). |
| Push tokens, rate-limit counters, ACL | **Backend DB** | Operational. |
| Plaintext message content, group keys, device private keys | **Never leave the browser** | E2EE. |

The only blob `purpose` strings are `"body"`, `"mls"`, and `"attachment"`. `KEY_BINDING` and `KEY_REVOKE` are inline-only and have none.

---

## 6. Wire format (normative)

All integers big-endian. **Binary fields carried as text in JSON or REST are base64url without padding**, including envelope JSON fields and **signature fields** (`sig` on `KEY_BINDING` / `KEY_REVOKE`, device-auth `sig`, and the SignatureMap once it has crossed the adapter). Alphabet is `A–Z a–z 0–9 - _` with **no** `=` padding. **Verifiers accept only that form** and reject standard base64 (`+`, `/`, `=`) and hex. The **wallet adapter** (`WalletSession.signMessage`, §11.3) is the boundary that normalizes wallet output — standard base64 or hex — to unpadded base64url; nothing past the adapter (client verify, API body, envelope `sig`, golden-vector `signatureMapB64url`) sees the wallet's native encoding. This rule does **not** rewrite the ASCII binding/revocation texts, which still carry lowercase hex public keys (§4.3), or mirror-node `key.key` hex (F1). It also does **not** base64-encode the HCS envelope. In an off-chain pointer the `sha256` is **32 raw bytes**; that same digest is unpadded base64url only when it appears in JSON or REST. Anything that fails to parse, has an unknown `ver`, or an unknown `kind` is **silently ignored** (never crash, never partially apply).

### 6.1 Envelope (the HCS message payload after chunk reassembly)

```text
offset  size  field     value
0       1     ver       0x01
1       1     kind      see table
2       1     flags     bit0 = OFFCHAIN_BODY, bits1-7 = 0
3       1     reserved  0x00
4       n     body      depends on kind (and flags)
```

**Empty inline bodies are invalid for every kind.** When `OFFCHAIN_BODY` is 0, `n` must be ≥ 1. A zero-length inline body is rejected for `MLS_APP`, `MLS_COMMIT`, `MLS_WELCOME`, `KEY_BINDING`, and `KEY_REVOKE` alike.

**The 4-byte header is unauthenticated.** `ver`, `kind`, `flags`, and `reserved` are not covered by an MLS signature or by the binding signature. **`CryptoEngine.process()` is the single inbound entry point** for a conversation message (§11.3). It enforces all of the following before the message is applied: `kind` matches the MLS content type (`MLS_APP` only application data, `MLS_COMMIT` only a commit, `MLS_WELCOME` only a Welcome); commits, proposals, and application messages are **`PrivateMessage` only** (a `PublicMessage` commit or proposal is always rejected); and MLS decoding is **strict** (any trailing bytes after the MLS message are rejected). A mismatch is rejected. Do not trust `kind` alone, and do not decode MLS messages on any other path.

| kind | name | body |
|------|------|------|
| 0x01 | `MLS_APP` | TLS-serialized RFC 9420 `MLSMessage` containing a `PrivateMessage` (application data), as produced by ts-mls `encode(mlsMessageEncoder, …)`. `PublicMessage` is rejected. Trailing bytes after the MLS message are rejected. |
| 0x02 | `MLS_COMMIT` | `MLSMessage` `PrivateMessage` (handshake) carrying a Commit, and `PrivateMessage` proposals. **`PublicMessage` commits and proposals are always rejected.** There is no public-commit fallback. Trailing bytes after the MLS message are rejected. |
| 0x03 | `MLS_WELCOME` | `u8 topicLen · topicId ASCII (e.g. "0.0.123") · u32 welcomeLen · MLSMessage(Welcome) · ratchetTree`. `ratchetTree` is a by-reference pointer only in the exact 59-byte form below; otherwise it is an inline TLS tree. |
| 0x10 | `KEY_BINDING` | UTF-8 JSON: `{"v":1,"kt":"ed25519" or "ecdsa","text":"<§4.3 text verbatim>","sig":"<signature, unpadded b64url>"}`. `sig` is an envelope signature field: verifiers accept only unpadded base64url (§6). **Inline-only** (below): no `OFFCHAIN_BODY`, no blob purpose. |
| 0x11 | `KEY_REVOKE` | UTF-8 JSON, one of: wallet-signed `{"v":1,"by":"wallet","kt":"ed25519" or "ecdsa","text":"<§4.9 revocation text verbatim>","sig":"<unpadded b64url>"}` · device-signed `{"v":1,"by":"device","signerDeviceId":"<exactly 16 lowercase hex, the device-id (§4.3)>","text":"<§4.9 revocation text verbatim>","sig":"<64-byte Ed25519 signature by the signer device key, unpadded b64url>"}`. Device-signed: `sig` is over `"gram/revoke/v1\n" + text` (domain-separated from wallet-signed messages). Both `sig` fields are envelope signature fields; standard base64 and hex are rejected. **Inline-only** (below): no `OFFCHAIN_BODY`, no blob purpose. |
| 0x20–0x7F | reserved | — |

**`flags.OFFCHAIN_BODY = 1`:** body is replaced by `sha256[32 raw bytes] · size u32 · blobId`. `sha256` is the raw 32-byte digest, not base64url. `size` is big-endian and **must be ≥ 1**; size 0 is invalid. `blobId` is **exactly 22 characters** of unpadded base64url (the encoding of 16 bytes); any other length or alphabet is rejected. Receivers fetch `GET /v1/blobs/{blobId}` and **verify `len == size` and `SHA-256 == sha256` before any use** (before MLS parse, tree parse, or attachment decrypt). Mismatch → drop, and do not decrypt or apply. The same verify-before-use rule applies to a ratchet-tree blob referenced from a Welcome and to an attachment ciphertext (§8.4, §8.5). **Rule: any envelope (commit, Welcome, proposal, app) whose encoded size would need more than 6 chunks (> 6,144 B) MUST be sent with `OFFCHAIN_BODY = 1`; the relay rejects larger inline envelopes.** Senders SHOULD also use it above 4,096 B (≈ 4 chunks) to save HCS fees. Applies to `MLS_APP`, `MLS_COMMIT`, and `MLS_WELCOME` only (proposals travel inside those), **not** to `KEY_BINDING` or `KEY_REVOKE`. Ordering is unaffected because the pointer itself is one small HCS message whose `messageId` (`lastSeq`) is the commit's position (§7.2). **Blob caps are two tiers (§10.5):** a message-body overflow blob (`purpose: "body"`, the off-chain body of an `MLS_APP` / application payload) ≤ **256 KB**; an MLS control blob (`purpose: "mls"`, commits, Welcomes, ratchet trees, proposals) ≤ **8 MB**. The relay and the blob API reject size 0, anything over the cap for its purpose, and a `blobId` that is not exactly 22 unpadded base64url characters. Those are the only `purpose` strings. `KEY_BINDING` and `KEY_REVOKE` have none. In JSON and REST the same digest is unpadded base64url; only the binary pointer stores it raw.

**Welcome `ratchetTree` (Q10, decided).** The field is a by-reference pointer **only** when it is exactly `0x01 ‖ sha256[32 raw bytes] ‖ u32be size ‖ blobId` and that encoding is **59 bytes** (`1 + 32 + 4 + 22`). `blobId` is 22 characters of unpadded base64url; `size` ≥ 1. A classifier that sees that 59-byte form with `size` **greater than 8 MB** returns **`invalid`**, and the Welcome is **rejected** (it is not treated as an inline tree and it is not fetched). **Anything else is an inline TLS-serialized ratchet tree**, including a longer remainder that happens to begin with `0x01`. Real ts-mls serialized trees begin with an MLS variable-length integer prefix. Observed first bytes are `0x42`, `0x48`, and `0x80`, never `0x01`. A TLS ratchet tree's first byte is **not** the high byte of a 4-byte length. A test vector of a real ts-mls tree must decode as inline and must not be classified as a reference. Rationale and that vector are recorded in `docs/crypto-decisions.md`.

The ratchet tree is carried **either** inline in the Welcome **or** by that reference, **never both**. That §6.1 field is the **only** carriage. The MLS `ratchet_tree` extension is **not** used. Use the reference **only** when the inline tree would exceed the inline envelope limits (§6.1, 6 chunks / 6,144 B); in that case the inline tree bytes are **omitted** and the field is only the 59-byte pointer. Builders that are **near** that inline cap **fall back to a by-reference tree instead of failing**. Fetch and verify the referenced blob (length + sha256) before use, same as any other off-chain pointer.

**`KEY_BINDING` and `KEY_REVOKE` are inline-only.** They are submitted only on the Directory topic and must fit within the inline chunk limit (≤ 6 chunks, ≤ 6,144 B). The UTF-8 JSON body is at most **6140 bytes** (4-byte header + body ≤ 6144). They are never sent as off-chain pointers or blobs. `flags.OFFCHAIN_BODY` must be 0. Receivers (clients and the backend directory index) **reject** any pointer form. An envelope of either kind that does not fit inline is invalid; it is not spilled to the blob store.

**Canonical JSON (normative for both kinds).** The body is UTF-8 with no BOM. Encoders emit one form. Decoders parse, re-encode with these rules, and **require byte-for-byte equality** with the original body; otherwise reject. Reject a BOM, any whitespace, reordered keys, duplicate or unknown keys, and non-canonical numbers (`1.0`, `1e0`, leading zeros). Key order is the order in the literals above: binding `v`, `kt`, `text`, `sig`; wallet revoke `v`, `by`, `kt`, `text`, `sig`; device revoke `v`, `by`, `signerDeviceId`, `text`, `sig`. `v` is the integer `1`. `signerDeviceId` is exactly 16 lowercase hex characters (§4.3).

**String escaping is minimal** (so a non-JS implementation can reproduce the exact bytes). Inside every JSON string, the only escapes are:

| Character | Written as |
|-----------|------------|
| `"` (U+0022) | `\"` |
| `\` (U+005C) | `\\` |
| newline (U+000A) | `\n` |

No other escape is produced or accepted. In particular there are **no `\u` sequences** (not `\u0022`, not `\u000a`, not any other) and **`/` is never written as `\/`**. Every other character, including `/`, is copied as its raw UTF-8 bytes. `\r`, `\t`, `\b`, `\f`, and `\/` are rejected. Binding and revocation text uses `\n` line endings and no other controls, so a canonical `text` value contains `\n` for those line breaks and nothing else escaped unless the text itself contains `"` or `\`.

**Chunking:** the **relay** submits with the SDK (`setMaxChunks(6)`, default chunk size 1024). Readers reassemble by `chunk_info.initial_transaction_id`. The reassembled value records `firstSeq` (raw HCS sequence number of **this message's first chunk**) and `lastSeq` (raw sequence number of **this message's last chunk**) and is ordered at the **consensus timestamp of its last chunk** (`ChunkReassembler` in `packages/chain`; must tolerate interleaving, duplicates, and missing chunks → drop the incomplete set after 5 min). **Chunks of other messages may sit inside `(firstSeq, lastSeq)`.** The span length `lastSeq − firstSeq + 1` is **not** this message's chunk count. **Gap detection counts raw topic sequence numbers before reassembly** (§7.3); it does not treat a span as a dense exclusive run of this message's chunks. Every sequence number (`firstSeq`, `lastSeq`, and each mirror `sequence_number`) must be a safe integer in `1` … `2^53−1`. Mirror parsers **reject** any other value (non-integers, values above `2^53−1`, zero, negatives).

**Identifier of a message (`messageId`):** `<topicId>/<lastSeq>` — the sequence number of the **last chunk**. `messageId` **remains `lastSeq`**. Single-chunk messages have `firstSeq === lastSeq`. Display time = mirror `consensus_timestamp` of that last chunk (not sender clock).

### 6.2 MLS parameters (fixed for `ver 0x01`)

| Parameter | Value |
|-----------|-------|
| Cipher suite | `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (id `0x0001`; ts-mls table) — RFC 9420's mandatory-to-implement suite |
| Credential | `basic`, identity = `hedera:mainnet:<acct>/dev:<device-id>` ASCII; `<acct>` is exactly `0.0.<num>` (§4.2); `device-id` is exactly 16 lowercase hex characters (§4.3); one leaf per device |
| `group_id` | 32 random bytes (no meaning) |
| KeyPackage lifetime | ≤ 30 days; ≥ 20 single-use + 1 last-resort package kept on the server **per device**; large groups need batch claiming (§8.5) |
| Handshake messages | **`PrivateMessage` only.** Public commits and proposals are always rejected. No public-commit fallback (§6.1). Trailing bytes after an MLS message are rejected |
| Padding | application payload padded to multiple of 128 B (§6.3) |
| Group policy | carried in a private-use GroupContext extension `0xFF01` (payload: `{"v":1,"owner":acct,"admins":[acct…],"addPolicy":"admins" or "members","max":500,"maxDevicesPerAccount":5}`); every `acct` is `0.0.<num>` (§4.2), never a `0x…` address; if ts-mls cannot carry custom extensions, fallback = signed `policy.update` app message (Crypto decides on Day 1 and records in `docs/crypto-decisions.md`) |
| Max members | **500 accounts** (config `MAX_GROUP_ACCOUNTS`); ≤ 5 devices/account ⇒ **≤ 2,500 leaves** (config `MAX_LEAVES = 2500`) |

Future suites (e.g. X-Wing PQ-hybrid ids listed in the ts-mls README) = bump **suite negotiation** inside KeyPackage capabilities; envelope `ver` stays `0x01` because the MLS message self-describes. Breaking envelope changes → `ver 0x02` on **new topics**.

### 6.3 Application plaintext (inside MLS application data)
UTF-8 JSON, then **trailing-space padded** to a multiple of 128 bytes (JSON parsers ignore trailing whitespace):

```json
{"v":1,"t":"text","id":"018f…uuidv7","body":"hello","re":null}
```

| `t` | extra fields | notes |
|-----|--------------|-------|
| `text` | `body` ≤ 2048 UTF-8 bytes, `re?` (reply-to id) | |
| `edit` | `target`, `body` | only sender of `target` honored |
| `delete` | `target` | UI-level hide; ciphertext remains on HCS forever (L5) |
| `react` | `target`, `emoji` | |
| `attach` | `blob`, `key` (b64url 32 B), `nonce` (24 B), `ct_sha256`, `size`, `mime`, `name`, `caption?` | §8.4 |
| `ctl` | `op`: `"leave"`, `"rename"`, `"policy.update"`, and others not yet closed | leave = request an admin to Remove (RFC 9420 forbids self-Remove commit). **The `op` list is not frozen.** |

`id` = UUIDv7 generated by sender; receivers dedupe by `(sender, id)`.

**Not frozen in the MVP protocol package (v0.3.4).** The table above, including the `ctl` `op` list, is the intended shape, not a closed codec. `packages/protocol` exports the `AppMessage` **type only**. It does not export an `AppMessage` encoder or decoder, and it does not freeze the `ctl` operations. A later amendment will define that codec. That amendment allows **additive optional fields** and sets a **size cap on `edit.body`**. Until then, do not treat this section as byte-for-byte wire law, and do not reject an unknown optional field as if the set were closed.

### 6.4 Size budget (estimates — Crypto agent **measures** them in the Day-1 spike and records them in `docs/sizes.md`)

| Item | Expected | Fits one HCS message (1024 B)? |
|------|----------|--------------------------------|
| KeyPackage (suite 1) | ~300–450 B | yes (but stored off-chain) |
| App message, ≤ 500 B plaintext | ~700–850 B | yes |
| App message, 2048 B plaintext | ~2.4 KB | 3 chunks (≈ 3× fee) |
| Commit Add/Remove, 2–8 members | ~0.7–2 KB | 1–2 chunks |
| Welcome + tree, 2 members | ~1.5 KB | 2 chunks |
| Commit adding 1–8 devices | ~1–4 KB | 1–4 chunks |
| Commit adding 500 accounts (≈ 500–2,500 leaves) | Add proposals carry one KeyPackage each (~0.3–0.5 KB) ⇒ **~0.2–1.2 MB** | **off-chain `mls` blob (≤ 8 MB)** |
| Welcome + ratchet tree, 500 leaves | tree ≈ 1,000 nodes; **~60–150 KB** | **off-chain `mls` blob (≤ 8 MB)** |
| Welcome + ratchet tree, 2,500 leaves | tree ≈ 5,000 nodes; **~0.3–0.8 MB** | **off-chain `mls` blob (≤ 8 MB)** |

All figures in this table are **estimates for planning only**, except the Day-1 Node measurement below. Crypto still records the full size set in `docs/sizes.md`. Welcome ratchet trees are carried only by the §6.1 field (inline or by reference). The MLS `ratchet_tree` extension is not used (v0.3.7).

**Measured (Day-1 Node spike, v0.3.3):** largest Welcome **957 KB** (`docs/perf-500.md`, PR #2). That is under the 8 MB MLS-control cap and under the 1 MB 500-leaf performance target. Chrome timings and the bundle size are in §8.6; this 957 KB figure is the Node measurement.

---

## 7. Conversation flows

### 7.1 1:1 (a DM is a 2-account MLS group; 2–10 device leaves)

```mermaid
sequenceDiagram
  autonumber
  participant A as Alice client
  participant API as API/Relay
  participant H as HCS
  participant B as Bob client
  A->>API: GET /v1/directory/bob (active device bindings + inboxTopics)
  A->>A: verify every binding (B1-B6) vs mirror key
  A->>API: POST /v1/keypackages/claim-batch {targets: bob's devices + Alice's other devices}
  API-->>A: one single-use KeyPackage per device
  A->>A: validate credentials (§4.6), createGroup, Add(all leaves), Commit
  A->>API: POST /v1/dms {peer: bob} (idempotent)
  API->>H: create Conversation topic T (submitKey=relay)
  API-->>A: {topicId: T}
  A->>API: POST /v1/topics/T/messages {COMMIT}
  A->>API: POST /v1/topics/<inbox of each added device>/messages {WELCOME(T, tree)}
  API->>H: submit COMMIT to T, WELCOME to each device inbox
  H-->>B: (WS fanout or mirror poll) WELCOME
  B->>B: joinGroup, subscribe to T, backfill from sequence 1
  A->>API: POST /v1/topics/T/messages {APP}
  API->>H: submit
  H-->>B: APP (decrypts)
```

- **Idempotent DM creation:** `POST /v1/dms {peer}` returns the existing topic if the pair already has one (unique index on sorted account pair). If both sides race, the loser's group is discarded and it joins via Welcome. (Backend is only a naming service here; no crypto trust.)
- **Multi-device DM:** the DM group contains **every active device of both accounts** (and the creator's own other devices). Each added device gets its own Welcome on its own inbox topic. A device added later is added by device-sync (§4.9).
- Alice's commit is positioned in the topic **before** any app message; Bob processes strictly by sequence.
- **Sender can't read own messages from HCS** without state → clients cache decrypted messages locally; MLS state is the source of truth for decryption.

### 7.2 Ordering and conflict rule (normative)
All members process a conversation topic **in ascending `messageId` order**, and `messageId` **remains `lastSeq`** (the last raw chunk's HCS sequence, §6.1). For epoch *E*: the **first** (lowest `messageId`) *valid* `COMMIT` that applies to epoch *E* wins; later commits for *E* are discarded by everyone (deterministic). The loser re-creates its proposals on the new epoch. App messages for epoch *E* after a commit to *E+1* are still decryptable only for the retained previous-epoch window (`MAX_PAST_EPOCHS = 2`) — otherwise drop with "undecryptable" placeholder. Gap detection is a separate check over the topic's raw chunk sequence numbers (§7.3). A `[firstSeq, lastSeq]` span may include other messages' chunks, so it is not an exclusive occupancy; that does not change commit order.

### 7.3 Gap handling
Gap detection counts **contiguity over raw HCS chunk sequence numbers, before reassembly**. Each mirror row (each chunk) has its own `sequence_number`, and that number must be a safe integer or the mirror parser rejects the row (§6.1). `firstSeq` and `lastSeq` on a reassembled envelope (§11.3 `LedgerMessage`) are this message's first and last chunk. **Other messages' chunks may be interleaved inside that span, so span length is not the chunk count.** A hole is a raw sequence number with no mirror row. It is not "filled" by lying inside some message's `[firstSeq, lastSeq]`. Do **not** detect gaps by comparing reassembled message ids: `messageId` **remains `lastSeq`**, so those values are not a dense series. Example: chunks of message A at sequences 2 and 4, and message B's chunk at 3, give A `firstSeq` 2, `lastSeq` 4, chunk count 2. `4 − 2 + 1` is 3, which is not A's chunk count. Sequence 3 is B, not a hole and not A's chunk. A missing sequence 3 would be a hole even though A's span covers it.

The client tracks that raw cursor per topic. On a WS event whose `firstSeq` is above the cursor, or on reconnect: backfill via `GET /api/v1/topics/{id}/messages?timestamp=gt:<lastTs>&order=asc&limit=100` (mirror) — **mirror is authoritative; API cache is a hint.** Mismatch between API and mirror ⇒ show warning and trust mirror. If the reassembler drops an incomplete chunk set after 5 min (§6.1), the missing raw sequences stay a gap and are backfilled here; the following message's `messageId` is not treated as contiguous with the previous one.

---

## 8. Groups, servers, membership, key rotation

### 8.1 Group chat
- Creator makes an MLS group + conversation topic (`POST /v1/groups`), is `owner` in the policy extension. The group is **single-network**. Its network is the creator's own leaf credential (`DeviceRef.network`) inside the group state, not a side field and not a new extension. After `exportState`/`importState` the same leaf still supplies it. Every later verified leaf must match that network; a device bound to another network is rejected. The creator's **other active devices** on that same network are added in the same first commit (so all of the creator's devices on that network see the group).
- **Add (batched):** an admin's client collects pending adds (from the UI, invite redemptions, device-sync) and commits them **in batches** (§8.5 cadence). For each target **account** it claims KeyPackages for **all active devices** of that account (§8.5 batching), validates credentials (§4.6), then `createCommit` with Add proposals. It posts one COMMIT to the topic and **one WELCOME per added device** to that device's inbox topic. New leaves cannot read history before their join epoch (MLS property; a feature).
- **Remove:** admin commits Remove → new epoch secrets the removed leaves lack. Removing an **account** removes **all its device leaves** in one commit. Clients **must reject** commits whose sender isn't permitted by policy (owner/admin for Remove; per `addPolicy` for Add; plus the own-account device-sync exception in §4.9).
- **Leave:** member sends `ctl:leave`; any admin client that sees it commits Remove of all that account's leaves. Until then the leaver is still in the epoch (UI shows "leaving…").
- **Key rotation triggers:** (a) every Add/Remove (inherent), (b) **scheduled self-Update**: a device sends an empty commit with UpdatePath after `ROTATE_EVERY_MSGS = 200` own messages or `7 days` since last (post-compromise security) — in large groups this is coordinated by the cadence rules in §8.5 so 2,500 leaves don't fight over epochs, (c) device add/revoke (§4.9).
- **Group size:** ≤ **500 accounts** ⇒ ≤ **2,500 leaves** (5 devices each). Crypto cost grows ~O(log n) for the TreeKEM path but **O(n)** for ratchet-tree/Welcome size and for the number of per-device Welcomes — see §8.5–8.6.

### 8.2 Servers and channels (Should-have S1)
- **Server** = backend record (`server_id`, name, icon, owner, `roles`, `channels`). **Channel** = a normal §8.1 group (own MLS group + own topic) linked to the server. Channel permission = *cryptographic membership* of that group.
- Roles (backend-enforced for server operations; client-enforced via group policy for crypto operations): `owner` > `admin` (create channels, invite, add/remove members) > `member`.
- **Invite link** `https://<app>/i/<code>` → `POST /v1/invites/{code}/redeem` marks the account as *pending* for all default channels. **An admin client must be online to run the Add commits** (no server-side commit authority exists by design). UI shows "waiting for an admin to let you in". Limitation L8.
- Public-by-default channel = all server members auto-added by admin clients; private channel = explicit member list.
- Client-visible server state (names, channel list) is fetched from the API in MVP (plaintext at the server). Post-MVP: move into an encrypted `__meta` channel.

### 8.3 Spam / abuse
Relay-only submission on conversation topics (`submitKey` = relay); relay enforces: authenticated device, account ∈ ACL for the topic, ≤ 30 msgs/min/account, ≤ 6 KB/envelope, ≤ 50 MB/day/account for blobs. Clients ignore any envelope that fails MLS validation (so a hostile relay cannot forge, only delay/drop/reorder-within-reason).

### 8.4 Attachments
Client generates random 32-byte key + 24-byte nonce → **XChaCha20-Poly1305** (`@noble/ciphers`, single shot, ≤ **8 MB** in MVP; streaming/chunked AEAD post-MVP) → uploads ciphertext (`POST /v1/blobs`, `purpose: "attachment"`) → sends `attach` app message with `{blob,key,nonce,ct_sha256,size,mime,name}`. Receiver downloads and verifies `len == size` and `SHA-256 == ct_sha256` **before** decrypting. A size of 0 is invalid. Do not decrypt first. File names/mime are inside the E2EE payload; the server sees only size and uploader. The 8 MB cap is per file and matches the MLS control-blob cap; it is **not** the 256 KB message-body overflow cap (§10.5). The `attach` app message itself stays a small inline (or, if it ever overflowed, `purpose: "body"`) envelope — the file bytes are the attachment blob.

### 8.5 Large groups (≤ 500 accounts / ≤ 2,500 leaves) and multi-device — mechanics

**Counting.** `MAX_GROUP_ACCOUNTS = 500` is enforced on **distinct accounts** in the MLS tree (leaves grouped by the account part of the credential). `MAX_LEAVES = 2,500` is a hard ceiling. We do **not** cap leaves below 2,500; instead we set performance budgets (§8.6) and measure. The Node spike and the Chrome rerun both met the **time** budgets at 500 and 2,500 leaves (§8.6), so no lower device cap is in effect. Peak JS heap after a 2,500-leaf Chrome run was 5.2 GB, over the heap budget. CR-10 (non-blocking, after PR #2) profiles that. If 2,500 leaves cannot meet the heap budget, Crypto proposes a **lower per-account device cap in large groups** (e.g. 5 → 3 for groups > 200 accounts) for Daniel to decide. That proposal does not switch the protocol to Appendix B.

**Off-chain for big handshake messages.** Commit / Welcome / proposal bodies that would exceed 6 chunks (> 6,144 B) go to the blob store as **MLS control blobs** (`purpose: "mls"`, ≤ **8 MB** each); the HCS message carries the 4-byte envelope header + `sha256‖size‖blobId` pointer (§6.1). One HCS message per commit regardless of size. Receivers **must** fetch the blob and verify `len == size` and `SHA-256 == sha256` **before any use** (MLS apply or tree parse); if the blob is unavailable or the check fails the client retries with backoff and shows "syncing…", never skips a commit and never applies unverified bytes (skipping would desync epochs). Size 0 is invalid. Blobs referenced by a conversation are retained for the conversation's lifetime (no expiry in MVP). Message-body overflow (`purpose: "body"`) is a different tier and is capped at 256 KB.

**KeyPackage fetch batching.**
- Each device keeps ≥ 20 single-use KeyPackages + 1 last-resort on the server (`PUT /v1/keypackages`). To add `k` devices an admin needs `k` KeyPackages.
- `POST /v1/keypackages/claim-batch` takes up to **100 accounts** (expanded server-side to all their active devices, ≤ 500 devices) per request and returns per-device results: `{account, deviceId, keyPackage, status: "ok" or "none" or "inactive"}`. Claims are atomic per device (single-use).
- Devices with no KeyPackage left: server returns the **last-resort** package (reusable; weaker forward secrecy for the join — L14) and flags it; the device tops up on next launch.
- Admin client validates each returned KeyPackage (signature, credential ↔ active binding, lifetime, suite) **before** using it; invalid ones are skipped and reported.

**Commit cadence and batching of adds.**
- Pending membership operations for a conversation are queued client-side and flushed as **one commit** when either `ADD_BATCH_WINDOW = 60 s` has elapsed since the first queued op, **or** `ADD_BATCH_MAX_DEVICES = 100` devices are queued, **or** the admin clicks "Add now". Removes are flushed immediately (security-relevant).
- **Single committer per conversation at a time:** owner/admins coordinate by the deterministic rule in §7.2 (first valid commit per epoch wins). A losing committer re-queues its proposals and retries after a random 2–10 s backoff. Fewer, bigger commits ⇒ fewer epoch conflicts and fewer HCS messages.
- Only **admins' clients** create membership commits for others; ordinary members never race them, except the own-account device-sync case (§4.9), which is restricted to adding/removing leaves of the committer's own account.
- Scheduled PCS self-Updates: at most **one per group per 24 h**, performed by the owner if online, else any admin (avoids epoch churn).

**Fan-out of Welcomes.** A commit adding `k` devices produces `k` Welcome envelopes (one per device inbox). Welcome contains the encrypted group secrets for that joiner plus, unless delivered separately, the ratchet tree. For large groups the ratchet tree is identical for all joiners of the same commit, so: **store the ratchet tree once as an MLS control blob** (`purpose: "mls"`, ≤ **8 MB**) and reference it from each Welcome. Encoding of `ratchetTree` is the Q10 rule in §6.1: by-reference **only** for the exact 59-byte form, and **only** when the inline tree would exceed the inline envelope limits; the inline tree is then omitted (never both). A reference whose `size` exceeds 8 MB is `invalid` and rejected. Every other byte string, including a real ts-mls tree, is inline TLS. A real tree is never misread as a reference (test vector; `docs/crypto-decisions.md`). The whole Welcome body can also be off-chain via `OFFCHAIN_BODY` (same 8 MB MLS cap). Each Welcome is a small HCS message in the joiner's inbox.

**Ordering.** The pointer message's HCS sequence is the commit's position; §7.2 first-valid-commit rule unchanged.

**Directory-driven device changes.** Clients subscribe to Directory updates for accounts in their conversations (backend WS `{"type":"dir","account"}`, cross-checked against mirror). On a new/revoked device they compute the required Add/Remove and enqueue it (§4.9).

### 8.6 Performance budget and benchmark (Day-1 spike + Day 4)

**Budgets (targets; desktop-class laptop, latest Chrome; "leaf" = device):**

| Operation | 500 leaves | 2,500 leaves (500 accounts × 5 devices) |
|---|---|---|
| Build a commit adding all members at once (admin) | ≤ 5 s | ≤ 20 s |
| Process that commit (existing member) | ≤ 3 s | ≤ 10 s |
| Join from Welcome incl. ratchet-tree fetch + verify (new member) | ≤ 5 s | ≤ 15 s |
| Encrypt / decrypt one application message | ≤ 50 ms | ≤ 100 ms |
| Serialized MLS state in IndexedDB | ≤ 5 MB | ≤ 25 MB |
| Peak JS heap | ≤ 512 MB | ≤ 1.5 GB |
| Off-chain MLS control blob (commit / Welcome / tree / proposal) | ≤ 1 MB (target) | ≤ 8 MB (target; also the hard cap at any size) |
| Main-thread blocking | none > 200 ms — run MLS in a **Web Worker** if needed | same |

**Hard caps (two tiers, normative — §10.5).** These are rejects, not budget misses: message-body overflow blobs (`purpose: "body"`) ≤ **256 KB**; MLS control blobs (commits, Welcomes, ratchet trees, proposals; `purpose: "mls"`) and attachment files (`purpose: "attachment"`) ≤ **8 MB** each. The 1 MB cell above is only the 500-leaf performance target for an MLS control blob. A control blob between 1 MB and 8 MB misses that target at 500 leaves and is still valid; over 8 MB is invalid at every size. Message-body overflow never uses the 8 MB tier. `KEY_BINDING` and `KEY_REVOKE` are not blobs: they are inline-only and have no `purpose` (§6.1).

**Benchmark:** `packages/crypto/bench/group-scale.bench.ts` builds a group of **500 accounts** in two variants — 1 device each (500 leaves) and 5 devices each (2,500 leaves) — and records commit-creation time, commit size, Welcome size, ratchet-tree size, join time, app-message encrypt/decrypt time, state size, and peak memory. Also measures **incremental** adds of 100 accounts into an existing 400-account group, and a Remove of 1 account (all its leaves). Output: `docs/perf-500.md` with a table and a **PASS/FAIL vs. budget**. Day 1 ran on Node and again in headless Chrome (Playwright). Time and bundle size are scored GO on both. Peak JS heap is the row above; the 2,500-leaf Chrome measurement misses it (CR-10).

**Day-1 Node result (v0.3.3) — GO.** Node 22, 4 cores. Full table in `docs/perf-500.md` (PR #2). Appendix B is **not** needed.

| Leaves | Commit | Process | Join |
|---|---|---|---|
| 500 | 0.60 s | 0.20 s | 0.12 s |
| 2,500 | 9.3 s | 1.4 s | 0.55 s |

Largest Welcome **957 KB**. These Node numbers meet the time budget.

**Chrome rerun (v0.3.5) — GO** on time and bundle size. Headless Chrome 157, same 4-core host. `docs/perf-500.md` (PR #2).

| Leaves | Commit | Process | Join |
|---|---|---|---|
| 500 | 0.36 s | 0.11 s | — |
| 2,500 | 7.0 s | 0.54 s | 0.21 s |

Encrypt/decrypt **< 0.3 ms** (inside the 50 ms / 100 ms budgets). ts-mls bundle **157 KB** minified / **44 KB** gzip. Peak JS heap after the 2,500-leaf Chrome run was **5.2 GB**, over the ≤ 1.5 GB budget. That is a risk for low-memory devices. The 500-leaf heap measurement is not in this revision. CR-10 profiles and reduces heap during commit building; it does not block the GO.

**Go/no-go rule (how the result was scored):** GO requires (a) and (b) from CR-1 and the 500-leaf time budget. Node and Chrome both meet that. If 2,500 leaves cannot meet the **heap** budget, Crypto proposes the §8.5 device-cap fallback for Daniel to decide rather than switching protocol, unless ts-mls also fails functionally.

### 8.7 HCS cost estimate at 500 accounts (estimates; Chain agent replaces with mainnet measurements)

Assumptions: `ConsensusSubmitMessage` = **$0.0008 per chunk-transaction** (conservative figure, F5; the SDK page says $0.0001), `ConsensusCreateTopic` = $0.01. Off-chain pointer envelope = 4 + 32 + 4 + 22 B = **62 B** ⇒ **1 chunk** (`blobId` is exactly 22 unpadded base64url characters, §6.1). Price per chunk is what the Chain agent must confirm.

| Scenario | HCS messages / chunks | Estimated cost |
|---|---|---|
| Create group of 500 accounts, **1 device each** (499 added) | 1 conversation-topic create + 1 commit (pointer) + 499 Welcomes (1 chunk each) | $0.01 + 500 × $0.0008 ≈ **$0.41** |
| Create group of 500 accounts, **5 devices each** (2,495 added leaves) | 1 create + 1 commit + 2,495 Welcomes | $0.01 + 2,496 × $0.0008 ≈ **$2.01** |
| Inbox topics (one-time per device, reused across conversations) | up to 5 per account | ≤ 2,500 × $0.01 = **$25** worst case for 500 accounts × 5 devices (one-time) |
| Add 100 accounts later (1 device each), batched in 1 commit | 1 commit + 100 Welcomes | ≈ **$0.08** |
| Remove 1 account with 5 devices (1 commit) | 1 commit | ≈ **$0.0008** |
| One chat message ≤ 500 B plaintext | 1 chunk | ≈ **$0.0008** |
| 10,000 chat messages in the group | 10,000 chunks | ≈ **$8.00** |
| Directory: link/revoke a device | 1 chunk | ≈ $0.0008 |

Blob storage is paid to the storage provider, not HCS: message-body overflow ≤ 256 KB, MLS control blobs and attachments ≤ 8 MB each (§10.5). Relay pays all HCS fees (D3). Note the multiplier: multi-device multiplies **Welcomes** and **inbox topics** by devices-per-account, not the per-message cost.

---

## 9. Metadata privacy and threat model

### 9.1 Who learns what

| Observer | Learns | Does **not** learn |
|----------|--------|--------------------|
| **Public ledger readers** (anyone with a mirror node) | Topic IDs, timing, ciphertext sizes (bucketed by padding), epoch numbers and `group_id` (plaintext in MLS `PrivateMessage` header), number of Welcomes per inbox, Directory: which accounts use the app, **how many devices each account has**, and their device public keys; blob pointers reveal sizes of large commits/Welcomes (≈ group size) | Message content, sender account (payer = relay), membership list (except by Welcome count / timing correlation), server/channel names |
| **Relay/backend operator** | Everything the ledger shows + authenticated account for each submit, IPs, which topics each account reads/writes, ACLs, push endpoints, server/channel names, attachment sizes/uploader | Message plaintext, attachment plaintext, MLS keys |
| **Mirror node operator** | Which IP reads which topic | Plaintext |
| **Wallet profile source** | Which `0.0.x` accounts Gram looked up, and the requester's IP, when the client fetches a profile from HashPack or another wallet profile source (§4.10) | Message content, device keys, MLS state. Profile fields are display-only and are not proof of identity |
| **Push provider** (Google/Mozilla/Apple) | That a notification was sent to an endpoint at time T | Content (payloads are content-free: `{"t":"n"}`, no topic/account) |
| **Malicious group member** | Plaintext of their own epochs; can screenshot/forward | Messages from epochs after they were removed |

### 9.2 Threat model

| Threat | MVP mitigation | Residual risk (known limitation) |
|--------|----------------|----------------------------------|
| Passive ledger observer reads messages | MLS AEAD; payer = relay | L1 metadata (timing, sizes, topic graph); ciphertext is **permanent** → "harvest now, decrypt later" (L2) |
| Malicious/compromised **backend** forges/reorders/drops | MLS signatures; client verifies binding vs mirror key; sequence gaps backfilled from mirror; safety numbers | Can censor/delay; can serve old KeyPackages; can lie about ACL/server names (L7) |
| Key substitution (MITM during first contact) | Binding signed by **wallet** and verified against mirror key; safety number UI | Mirror node trust (L4); users who skip safety-number checks |
| **Account-key theft** (attacker controls wallet) | Existing devices show a "new device linked" alert from the Directory watcher; any active device can revoke the attacker's device (§4.9); safety-number change is surfaced | Attacker can link their own device (up to the cap of 5), read messages sent **after** it is added, and, if they can approve the backup unlock prompt, restore the encrypted history backup. Wallet holder can revoke all devices and delete the backup. |
| **Stolen/lost device** (one of several) | Revoke it from another device or with the wallet. From the revocation's directory sequence, honest clients reject that device's messages even before Remove. Remove then rotates the epoch | Until Remove lands the revoked device can still decrypt epochs it already holds (L13); messages already on that device remain readable to whoever holds it |
| **Compromised device revokes sibling devices** (device-signed `KEY_REVOKE`) | Revocation by device is limited to devices of the **same account**; alerts on all devices; wallet-signed re-link restores | Denial-of-service against the user's other devices; no confidentiality loss for others |
| **Malicious wallet app / signature-format quirk** | Strict verification against mirror-node account key; per-wallet golden vectors (§4.8); ASCII-only signed text with `gram:` header + network + dir-topic | An untested wallet may be unsupported (shown as such), never silently accepted |
| **Spoofed display name or avatar** | Profile metadata is display-only (§4.10). Identity checks, bindings, MLS credentials, and safety numbers use the verified `0.0.x` account. The account ID stays visible next to any display name | A user who ignores the `0.0.x` ID can be misled by a lookalike name or picture. HashPack can return stale or attacker-chosen display fields |
| **Rogue/withheld off-chain blob** (large commit/Welcome) | SHA-256 + size check; retry with backoff; never skip a commit | Availability stall for that conversation until blob is available (L15) |
| **Device compromise** (XSS, malware, stolen unlocked laptop) | Non-extractable wrapping key; CSP strict, no inline scripts, Trusted Types where feasible; MLS PCS limits future exposure after rotation | L6 all local state readable by code running in origin; no hardware key storage |
| Removed member keeps reading | Remove commit rotates epoch secrets | Can read everything up to removal (cannot be undone); can still see the topic exists |
| Replay of old bindings / revocations / commits | B5 device state machine (sequence order). A revoked key stays bound and is never rebound (B7). First-valid-commit rule | — |
| Spam into conversation topics | `submitKey` = relay + rate limits | Directory topic is permissionless (junk costs attacker HBAR; indexer drops invalid) |
| Malicious member (insider) | Policy enforcement by clients on commits | Inside a group, any member can leak plaintext |
| Hedera network/mirror outage | Backend cache serves hints; clients backfill later | Availability L10 |
| Relay key theft | Secrets manager; rotate via `adminKey` `TopicUpdate`; low-balance payer | Attacker can spam/censor until rotated, cannot decrypt/forge |

### 9.3 Known MVP limitations (publish these in the README)
- **L1** Traffic-analysis/metadata is not hidden (timing, sizes, graph).
- **L2** HCS history is permanent and public; no real deletion. Future quantum break of X25519 would expose recorded ciphertext (PQ suites = upgrade path).
- **L3** Up to 5 devices per account. MLS still has no past-epoch sync. A wallet-locked history backup can restore decrypted pre-link history (`docs/history-backup.md`). Losing the wallet and every device that holds the backup key loses that backup. ECDSA restore needs a linked device that still holds the DEK.
- **L4** Mirror-node/backend trusted for availability and the *account key lookup*; no multi-mirror cross-check yet (add: query two mirrors).
- **L5** "Delete for everyone" is cosmetic.
- **L6** Browser key storage is not hardware-backed; XSS = game over for that session.
- **L7** Server/channel names, roles and ACLs are plaintext at the backend.
- **L8** Server invites require an admin client online.
- **L9** Public commits and proposals are rejected. If ts-mls cannot emit a `PrivateMessage` handshake, the commit fails closed; it is not sent as a `PublicMessage`.
- **L10** Relay is a single point of failure/centralization for writes.
- **L11** ts-mls and our integration are **unaudited**.
- **L12** Group size ≤ 500 accounts (≤ 2,500 device leaves). Time budgets are met in Node and Chrome (§8.6). Peak JS heap after a 2,500-leaf Chrome run was 5.2 GB, over the 1.5 GB budget, which is a risk for low-memory devices (CR-10).
- **L13** Adding a device needs an authorized committer online (another device of the same account or a group admin); until then the new device is "pending". A revoked device's **messages are rejected** from the revocation's directory sequence, before Remove. Until Remove lands, that device can still **decrypt** epochs it already holds.
- **L14** Last-resort KeyPackages are reusable; weaker forward secrecy for that join.
- **L15** Large commits/Welcomes depend on blob-store availability.
- **L16** Multi-device multiplies Welcomes/inbox topics and leaks device counts per account to the backend and (via inbox topics/Directory) to ledger observers.
- **L17** Wallet profile lookups can reveal to that profile source which `0.0.x` accounts a client asked about. Display names and avatars are untrusted decoration (§4.10).

---

## 10. Backend API (draft, `/v1`)

Conventions: JSON over HTTPS. **REST request and response schemas for `/v1` are owned by Backend and are due Day 2** (zod in `packages/api-client`, which Backend owns). OpenAPI is generated from those schemas (this becomes the **public dapp API** later). They are not part of Crypto's Day-1 envelope codec in `packages/protocol`. Binary fields in JSON = **unpadded base64url**; signature fields included; the off-chain pointer's `sha256` stays raw only inside the binary envelope (§6). Verifiers reject standard base64 and hex. Every account field in these schemas is exactly `0.0.<num>` (§4.2). A `0x…` EVM address, or any other account spelling, is rejected with `{"error":{"code":"INVALID_ACCOUNT",…}}` and is not resolved. Hedera entity-id numbers in these schemas are int64-capped (§4.2). The deployment network is `mainnet`. `blobId` is exactly 22 unpadded base64url characters; `size` 0 is rejected. Profile metadata is not a `/v1` identity field (§4.10). Errors: `{"error":{"code":"…","message":"…"}}`. Auth: `Authorization: Bearer <JWT>` (device-key based, §10.1) unless marked *public*. Idempotency: `Idempotency-Key` header on all POSTs that submit to HCS. All timestamps from Hedera are strings `"seconds.nanos"`.

### 10.1 Auth
| Method & path | Auth | Request → Response |
|---|---|---|
| `POST /v1/auth/challenge` | public | `{account, devicePk}` → `{nonce, text}` (text = ASCII `"gram auth v1\nnonce:…\nexp:…"`). `account` must be `0.0.<num>`; a `0x…` value is `INVALID_ACCOUNT` (§4.2) |
| `POST /v1/auth/token` | public | `{account, devicePk, nonce, sig}` (`sig` = Ed25519 over text, **unpadded base64url** only) → `{access (15 min), refresh (7 d)}`. `account` must be `0.0.<num>`. Device must be an **active device** of the account in the directory index (revoked ⇒ rejected). |
| `POST /v1/auth/refresh` | refresh | → new access token |

### 10.2 Devices and directory
| Method & path | Auth | Notes |
|---|---|---|
| `POST /v1/devices/prepare` | public, IP-rate-limited 5/h | `{account, devicePk}` → `{inboxTopic, dirTopic, network, template}`. `account` must be `0.0.<num>`; a `0x…` value returns `INVALID_ACCOUNT` (§4.2). Verifies account exists + key type on the **mainnet** mirror; `network` in the response is `mainnet`. Creates a **per-device** Inbox topic (idempotent per account+devicePk); returns `DEVICE_LIMIT_REACHED` if the account already has 5 active devices. `template` includes `device-id`. |
| `POST /v1/devices/register` | public | `{text, sig, keyType}` (`sig` = unpadded base64url) → verifies B1–B6 incl. cap B5a → submits an **inline** `KEY_BINDING` to Directory (reject `OFFCHAIN_BODY` and any envelope over 6,144 B; no blob purpose, §6.1) → `{sequence, consensusTimestamp}` (`sequence` is that message's `messageId` = `lastSeq`; a binding fits in one chunk so `firstSeq === lastSeq`) |
| `POST /v1/devices/revoke` | public (wallet-signed) **or** device (device-signed) | `{envelope}` = an **inline** `KEY_REVOKE` envelope (§6.1; reject pointer form and anything over 6,144 B; no blob purpose) → verifies (§4.9) → submits to Directory → invalidates the revoked device's tokens → `{sequence}` |
| `GET /v1/devices` | device | → active + revoked devices of the caller's account: `[{deviceId, label?, inboxTopic, linkedAt, revokedAt?}]` (Devices screen) |
| `PUT /v1/devices/:deviceId/label` | device | `{label}` (≤ 40 chars, off-chain) |
| `GET /v1/directory/:account` | public | `account` must be `0.0.<num>`; a `0x…` path value is `INVALID_ACCOUNT` (§4.2). → `{devices: [{deviceId, binding: {text, sig, keyType}, hcs: {topicId, sequence, consensusTimestamp}, status: "active" or "revoked"}], inboxTopics: {...}}` — all devices, with computed status. Profile metadata is not part of this response (§4.10) |
| `GET /v1/directory?accounts=a,b,c` | public | batch (≤ 50) |

### 10.3 KeyPackages
| Method & path | Auth | Notes |
|---|---|---|
| `PUT /v1/keypackages` | device | `{packages: [b64url…]}` ≤ 50; server validates structure, suite, lifetime, leaf sig key == an active device key of the uploading account; `lastResort: true` allowed once |
| `POST /v1/keypackages/claim` | device | `{account, deviceId?}` → one single-use package for one device (deleted on claim; falls back to last-resort) |
| `POST /v1/keypackages/claim-batch` | device | `{accounts: [≤ 100]}` → `{results: [{account, deviceId, keyPackage?, status: "ok" or "last-resort" or "none" or "inactive"}]}` expanded to every **active** device of each account (≤ 500 devices). Atomic per device. Rate-limited: 10 batch calls/min/device |
| `GET /v1/keypackages/count` | device | → `{remaining}` (client tops up at < 10) |

### 10.4 Conversations and messages (relay)
| Method & path | Auth | Notes |
|---|---|---|
| `POST /v1/dms` | device | `{peer}` → `{conversationId, topicId, created}` idempotent. `peer` must be `0.0.<num>`; a `0x…` peer is `INVALID_ACCOUNT` (§4.2) |
| `POST /v1/groups` | device | `{members: [account…], serverId?, channelId?}` → `{conversationId, topicId}` (creator is ACL owner). Every member account must be `0.0.<num>`; any `0x…` member rejects the request |
| `PUT /v1/conversations/:id/acl` | device (owner/admin) | `{add: [account], remove: [account], sig}` — ACL only controls **who may submit via relay**; real membership is cryptographic |
| `POST /v1/topics/:topicId/messages` | device | `{envelope: b64url}` (unpadded) + `Idempotency-Key` → `{firstSeq, lastSeq, consensusTimestamp, topicId}`. `messageId` = `lastSeq` (§6.1). Checks: ACL (or inbox: any authenticated account may post a WELCOME to a device inbox), size ≤ 6144, header sane, rate limits. Returns after receipt + mirror confirmation (≤ ~8 s p95). |
| `GET /v1/topics/:topicId/messages?after=<seq>&limit=100` | device | Cached mirror view `{messages: [{firstSeq, lastSeq, consensusTimestamp, payload: b64url (reassembled, unpadded)}]}`. `messageId` = `lastSeq`. `after` is a raw chunk sequence: return reassembled messages whose span is entirely above `after`. Clients must not treat `lastSeq` as a dense cursor (§7.3). |
| `GET /v1/ws` | device (ticket) | WebSocket; client sends `{"sub":[topicId…]}`; server pushes `{"type":"msg","topicId","firstSeq","lastSeq","consensusTimestamp","payload"}` (`messageId` = `lastSeq`) and `{"type":"dir","account"}` on binding changes. Gap checks use `firstSeq`/`lastSeq` against the raw cursor, not `lastSeq` alone. |

### 10.5 Blobs
| Method & path | Auth | Notes |
|---|---|---|
| `POST /v1/blobs` | device | `{size, sha256, purpose}` → `{blobId, uploadUrl (presigned PUT, 10 min)}`. `purpose` is `"body"` (message-body overflow), `"mls"` (MLS control: commits, Welcomes, ratchet trees, proposals), or `"attachment"` — those three strings only. `KEY_BINDING` and `KEY_REVOKE` have no purpose and are never uploaded (inline-only, §6.1). Quota 50 MB/day. Caps: `"body"` ≤ **256 KB**; `"mls"` ≤ **8 MB**; `"attachment"` ≤ **8 MB**. `size` 0 is invalid. `sha256` is unpadded base64url of the 32-byte digest (raw 32 bytes only inside a binary off-chain pointer, §6.1). `blobId` in the response is exactly 22 unpadded base64url characters. Reject unknown purpose, size 0, and oversize before issuing `uploadUrl`. |
| `GET /v1/blobs/:blobId` | device | 302 → presigned GET (blob IDs are 128-bit random capabilities; contents are ciphertext) |

### 10.6 Push
| Method & path | Auth | Notes |
|---|---|---|
| `POST /v1/push/subscriptions` | device | Web Push `{endpoint, keys}` |
| `DELETE /v1/push/subscriptions/:id` | device | |
Payload is always the constant `{"t":"n"}` (no topic, no sender). Service worker fetches fresh data itself.

### 10.7 Servers (Should-have)
`POST /v1/servers` · `GET /v1/servers/:id` · `POST /v1/servers/:id/channels` (creates group+topic, links) · `POST /v1/servers/:id/invites` → `{code, expires}` · `POST /v1/invites/:code/redeem` · `PUT /v1/servers/:id/members/:account/role` (owner/admin only; server verifies the caller's role in DB) · `GET /v1/servers/:id/pending` (admins: accounts waiting for Add commits).

### 10.8 Future public API (design constraint, not built)
Every resource is scoped to `{account, app}`; add `apps` table + API keys (`X-Api-Key` + origin allow-list) + per-app rate limits; JS SDK = `packages/core` + `packages/api-client` published as `@gram/sdk`; dapps embed the chat widget or use headless `MessagingClient` (see §11.3).

### 10.9 Data model (Postgres, Drizzle)
`accounts(account PK, network, created_at)` · `devices(account, device_id, device_pk, inbox_topic, label, status, linked_seq, revoked_seq, PK(account, device_id))` · `keypackages(id, account, device_id, blob, last_resort bool, claimed_at)` · `device_conversations(account, device_id, conversation_id)` (for device-sync fan-out: which conversations a device has a leaf in — backend-side hint only) · `conversations(id, topic_id UNIQUE, kind, server_id?, channel_id?, created_by)` · `acl(conversation_id, account, role)` · `servers, channels, server_members, invites` · `blobs(id, uploader, size, sha256, purpose, created_at)` where `purpose` ∈ `body` (≤ 256 KB) | `mls` (≤ 8 MB) | `attachment` (≤ 8 MB) only — `KEY_BINDING` and `KEY_REVOKE` are inline-only and have no purpose (§6.1) · `push_subs(id, account, endpoint, keys)` · `hcs_cache(topic_id, sequence, consensus_ts, payload bytea) PK(topic_id, sequence)` — **one row per raw HCS chunk sequence** so gap detection runs before reassembly (§7.3); the messages API groups a chunk set into one reassembled envelope with `firstSeq`/`lastSeq` · `idempotency(key, response)`. **No plaintext message content, no private keys, ever.** Logs redact tokens, keys, payloads.

---

## 11. Stack and monorepo

### 11.1 Stack
pnpm workspaces + turborepo · TypeScript 5.9 (strict, `noUncheckedIndexedAccess`, ESM) · Vitest · Playwright · ESLint + Prettier · React 19 + Vite + TanStack Query + Zustand (UI state) + `idb` (IndexedDB) · Fastify 5 + `@fastify/websocket` + zod + Drizzle/Postgres + pino + `web-push` + S3 SDK (R2/MinIO) · Docker Compose for local Postgres/MinIO · Hedera **mainnet** for integration. CI: GitHub Actions (lint, typecheck, unit, vectors, e2e-sim; nightly e2e-mainnet). The web app is deployed at `https://app.usegram.app`.

### 11.2 Layout and ownership

**Scaffolding order.** **Crypto lands first:** the monorepo skeleton (pnpm workspaces + turborepo, npm scope `@gram/*`, root `package.json` / `pnpm-workspace.yaml` / `turbo.json` / `tsconfig.base.json`) and `packages/protocol` (envelope codec + types). Other agents build on that skeleton; they do not create a second workspace. **Chain** owns `FakeLedger` and the ledger-side §11.3 interfaces (`WalletSession`, `WalletConnector`, `MirrorReader`, `HederaSubmitter`, `verifyWalletSignature`). Eng owns CI, `TestWallet`, and the rest of `test-kit`.

```text
gram/
├── apps/
│   ├── web/                 # Vite + React client                 [CLIENT]
│   └── api/                 # Fastify server + relay + workers    [BACKEND]
├── packages/
│   ├── protocol/            # FROZEN CONTRACT: envelope codec + types (not /v1 REST schemas),
│   │                        #   binding text builder/parser, constants, golden vectors
│   │                        #   [CRYPTO owns and lands first; contract-change rules §12.3]
│   │                        #   EXCEPT vectors/wallets/: Chain authors via PR, Crypto
│   │                        #   approves as directory owner, Eng reviews (§4.8)
│   ├── crypto/              # MLS wrapper, device keys, attachments, safety numbers      [CRYPTO]
│   │                        #   package root must NOT export plaintext state codecs
│   │                        #   or private KeyPackages (v0.3.6)
│   ├── chain/               # wallet adapter (b64url normalization), mirror reader,
│   │                        #   chunk reassembly, Hedera submitter (node-only),
│   │                        #   account-key lookup; ledger-side §11.3 interfaces         [CHAIN]
│   ├── core/                # client orchestration: session, conversations, sync engine,
│   │                        #   local store (public SDK seed)                            [CLIENT]
│   ├── api-client/          # /v1 request+response zod schemas (Backend, due Day 2)
│   │                        #   and the typed fetch+WS client                         [BACKEND]
│   └── test-kit/            # TestWallet, fixtures, golden-vector runner, e2e helpers    [ENG]
│                            # FakeLedger (in-memory HCS+mirror) lives here but is owned
│                            #   by CHAIN (ledger-side §11.3 doubles)
├── e2e/                     # Playwright suites                                          [ENG]
├── infra/                   # docker-compose, Dockerfiles, CI workflows                  [ENG + BACKEND]
├── docs/                    # SPEC.md (this), crypto-decisions.md, sizes.md, STATUS.md,
│                            #   CONTRACT-CHANGES.md, THREAT-MODEL.md, SECURITY.md        [all; ENG curates]
├── .github/CODEOWNERS       # protocol/** → Crypto, except protocol/vectors/wallets/** → Crypto approves (directory owner); Chain authors; Eng reviews
├── pnpm-workspace.yaml  turbo.json  tsconfig.base.json  package.json   # skeleton landed by CRYPTO; pnpm overrides: @hiero-ledger/sdk single version
```

**Dependency direction (enforced by ESLint `no-restricted-imports` / dependency-cruiser in CI):**
`protocol ← crypto, chain, api-client ← core ← web` · `protocol, chain(node-only parts), api-client ← api` (api imports the Backend-owned `/v1` zod schemas) · `test-kit` may depend on any package but no package depends on it except in tests. `crypto` must **not** import `chain` or `api-client`; `chain` must not import `crypto`. Only `core` composes them.

### 11.3 Interface boundaries (TypeScript — these signatures are frozen on Day 1; extend, don't mutate)

Names frozen at the **PR #1 merge** are recorded in `docs/CONTRACT-CHANGES.md`. That record includes `BindingInput` and `RevocationInput`; `EnvelopeKind` as **both a const object and a type**; and `ProtocolError` codes `malformed` and `oversize`. The sketch below uses those names. Where this sketch and `docs/CONTRACT-CHANGES.md` disagree on a name that PR #1 froze, the contract-changes file is the name record and this section is updated to match. `AppMessage` in the crypto sketch is the exported type only; its codec is not frozen (§6.3).

```ts
// packages/protocol/src/types.ts
export type Network = "mainnet" | "testnet" | "previewnet"; // Gram deployment accepts only "mainnet"; the other names exist so verifiers can reject them (§4.2, B2)
export type AccountId = string;            // exactly "0.0.<num>"; num ≤ int64 max; reject 0x EVM addresses (§4.2)
export type TopicId = string;              // "0.0.67890"; each number ≤ int64 max (§4.2)
export type Bytes = Uint8Array;
export interface LedgerMessage {           // chunk-reassembled; gap checks use raw topic sequences (§7.3)
  topicId: TopicId;
  firstSeq: number;                        // safe integer; this message's first chunk. Other messages may be interleaved before lastSeq.
  lastSeq: number;                         // safe integer; this message's last chunk; messageId = lastSeq. lastSeq - firstSeq + 1 is not the chunk count.
  consensusTimestamp: string;              // last chunk, "1234567890.000000001"
  payload: Bytes;                          // reassembled envelope bytes
  payerAccountId?: AccountId;
}
export type EnvelopeKind = 0x01 | 0x02 | 0x03 | 0x10 | 0x11;
// Also a const object of the same name (PR #1). See docs/CONTRACT-CHANGES.md.
export type DeviceId = string;             // exactly 16 lowercase hex chars (§4.3); example 139e3940e64b5491
export interface DeviceRef { account: AccountId; network: Network; deviceId: DeviceId } // exact leaf match on this triple (§4.6)
export interface Envelope { ver: 1; kind: EnvelopeKind; offchain: boolean; body: Bytes }
export function encodeEnvelope(e: Envelope): Bytes;
export function decodeEnvelope(b: Bytes): Envelope | null;   // null = ignore
export function buildBindingText(i: BindingInput): string;    // §4.3, exact
export function parseBindingText(t: string): BindingInput | null;
export function buildRevocationText(i: RevocationInput): string;  // §4.9, exact
export function parseRevocationText(t: string): RevocationInput | null;
export const MAX_GROUP_ACCOUNTS = 500; export const MAX_DEVICES_PER_ACCOUNT = 5; export const MAX_LEAVES = 2500;
export const MAX_BLOB_BODY = 256 * 1024;          // message-body overflow (`purpose: "body"`)
export const MAX_BLOB_MLS = 8 * 1024 * 1024;      // commits, Welcomes, ratchet trees, proposals
export const MAX_BLOB_ATTACHMENT = 8 * 1024 * 1024;
// Purposes are only "body" | "mls" | "attachment". KEY_BINDING and KEY_REVOKE are inline-only and have no purpose (§6.1).

// packages/chain  (CHAIN agent)
export interface WalletSession { accountId: AccountId; network: Network; // accountId is 0.0.<num>; network is mainnet for this deployment (§4.2)
  walletName?: string;                                               // from WalletConnect session metadata (HashPack, Blade, …)
  signMessage(ascii: string): Promise<{ signatureMapB64url: string }>;  // hedera_signMessage; normalizes wallet output (standard base64 or hex) to unpadded base64url at this boundary (§6)
  disconnect(): Promise<void>; }
export interface WalletConnector { connect(): Promise<WalletSession>; restore(): Promise<WalletSession | null>; }
export interface MirrorReader {
  getAccountKey(a: AccountId): Promise<{ type: "ED25519" | "ECDSA_SECP256K1"; keyHex: string } | { type: "UNSUPPORTED" }>;
  getMessages(t: TopicId, o: { afterTimestamp?: string; afterSequence?: number; limit?: number }): Promise<LedgerMessage[]>;
  watch(t: TopicId, from: { afterSequence: number }, cb: (m: LedgerMessage) => void): () => void; // REST polling impl
}
export interface HederaSubmitter {                 // node-only (api)
  createTopic(o: { memo: string; submitKey?: boolean; adminKey?: boolean }): Promise<TopicId>;
  submit(t: TopicId, payload: Bytes, o?: { maxChunks?: number }): Promise<{ firstSeq: number; lastSeq: number; consensusTimestamp: string }>;  // messageId = lastSeq
}
export function verifyWalletSignature(a: { text: string; signatureMapB64url: string; key: { type: string; keyHex: string } }): { ok: boolean; scheme?: string };  // unpadded b64url only; known schemes only (§4.8)

// packages/crypto  (CRYPTO agent) — pure, no network, no DOM except IndexedDB behind KeyStore
export interface KeyStore { // public
  get(k: string): Promise<Bytes | undefined>; put(k: string, v: Bytes): Promise<void>; del(k: string): Promise<void>;
  getKey(k: string): Promise<CryptoKey | undefined>;  // additive; non-extractable WebCrypto key, never raw bytes
  putKey(k: string, v: CryptoKey): Promise<boolean>; // atomic create-if-absent: true if this call created it, false if one already existed; loser re-reads (§4.1)
}
export interface VerifiedDevice { // public, flat — not { ref, signingKey }
  network: Network;
  account: AccountId;
  deviceId: DeviceId;
  signaturePublicKey: Bytes;        // raw 32-byte Ed25519 public key of the ACTIVE binding
}
export interface DirectoryResolver { // public
  // asOf is explicit on every call, never read from global mutable state (§4.6).
  // For a ledger message, asOf = latest Directory sequence whose consensus timestamp
  // is <= that message's last-chunk consensus timestamp.
  activeDevices(a: AccountId, asOf: number): Promise<VerifiedDevice[]>;
}
export interface CryptoEngine {
  createDeviceKey(a: AccountId, net: Network): Promise<{ devicePkHex: string }>;
  signAuthChallenge(text: string): Promise<Bytes>;
  generateKeyPackages(n: number, lastResort?: boolean): Promise<Bytes[]>;                    // b64url'd by caller
  createConversation(o: { groupId?: Bytes; policy: GroupPolicy; add: Bytes[] /*keypackages*/ }): Promise<Outbound>; // network comes from the creator's own leaf credential inside the group, not a side field (§8.1)
  zeroDetachedKey(keyPackage: Bytes): void; // only a key package never attached to a group; reject if it has been attached
  addMembers(gid: Bytes, kps: Bytes[]): Promise<Outbound>;
  removeMembers(gid: Bytes, accounts: AccountId[]): Promise<Outbound>;   // removes ALL device leaves of each account
  syncDevices(gid: Bytes, d: { add: Bytes[] /*keypackages of new own devices*/; remove: DeviceRef[] }): Promise<Outbound>;  // own-account device add/revoke (§4.9)
  listLeaves(gid: Bytes): Promise<{ leaf: DeviceRef; account: AccountId }[]>;
  selfUpdate(gid: Bytes): Promise<Outbound>;
  joinFromWelcome(welcomeBody: Bytes): Promise<{ gid: Bytes; topicId: TopicId }>;
  encrypt(gid: Bytes, app: AppMessage): Promise<Envelope>;  // AppMessage type only; codec not frozen (§6.3)
  process(topicId: TopicId, m: LedgerMessage): Promise<ProcessResult>;  // the ONLY inbound entry point: process(topicId, LedgerMessage). Idempotent by (topic, messageId) where messageId = m.lastSeq. Enforces kind vs MLS content type, PrivateMessage-only commits/proposals/app messages, and strict decode (no trailing bytes) (§6.1). Sender checked on the pre-commit tree against asOf(m).
  exportState(): Promise<Bytes>; importState(b: Bytes): Promise<void>;  // wrapped AAD = version byte || UTF-8 "gram/mls-state/v1". import never creates the wrapping key. Restored ClientState holds private keys and must not be copied or persisted unwrapped (§4.1)
  encryptAttachment(file: Bytes): Promise<{ ciphertext: Bytes; desc: AttachDesc }>;
  decryptAttachment(ct: Bytes, desc: AttachDesc): Promise<Bytes>;
}
export type Outbound = { toTopic: Envelope[]; toInboxes: { device: DeviceRef; envelope: Envelope }[] };  // engine marks off-chain when > 6 chunks; core uploads blob and fills pointer
export type ProcessResult =
  | { kind: "app"; sender: AccountId; msg: AppMessage; messageId: number; consensusTimestamp: string }  // messageId = LedgerMessage.lastSeq (§6.1)
  | { kind: "membership"; added: DeviceRef[]; removed: DeviceRef[]; epoch: number }
  | { kind: "ignored"; reason: string } | { kind: "undecryptable"; reason: string };

// packages/api-client (BACKEND agent): /v1 request and response zod schemas, due Day 2,
// plus one method per §10 endpoint, same names, + ws subscribe().
// packages/core (CLIENT agent): MessagingClient { init(), linkDevice(), startDm(account), createGroup(), send(), onMessage(), ... }
```

**Deferred to PR #3** (decided here; not part of the PR #2 implementation):
- `CryptoEngine.process` is idempotent by `(topicId, lastSeq)`. `messageId` remains `lastSeq` (§6.1). The same `(topicId, lastSeq)` delivered twice does not apply twice.
- The crypto API **rejects** `ratchetTreeExtension: true`. Welcome trees use only the §6.1 field; the MLS `ratchet_tree` extension is not a carriage.
- A golden vector covers the wrapped-state header: the leading version byte and AAD `version ‖ UTF-8 "gram/mls-state/v1"` (§4.1).

**Test doubles are first-class:** **Chain** ships `FakeLedger` (implements the ledger-side `MirrorReader` + `HederaSubmitter` in memory, with configurable delay/reorder/duplicate/chunking; chunk sequence numbers are raw HCS sequences so gap detection can run before reassembly, and each reassembled `LedgerMessage` has `firstSeq`/`lastSeq`). **Eng** ships `TestWallet` (implements `WalletSession` with a local Ed25519 *or* ECDSA key, the exact `\x19Hedera Signed Message` prefix, and `signMessage` returning unpadded base64url). Both are Day-1 deliverables, after Crypto's skeleton and `protocol` types. **Sequencing exception:** Crypto lands the monorepo skeleton and `packages/protocol` (envelope codec + types) **first**. After that, no agent may block on another agent's real implementation — everyone codes against `protocol` + `FakeLedger` / `TestWallet`.

---

## 12. Working agreement for the agents

### 12.1 Roster
| Agent | Owns | Never touches |
|-------|------|---------------|
| **Crypto** | Monorepo skeleton (pnpm + turborepo, `@gram/*`), landed **first**; `packages/crypto`; `packages/protocol` (envelope codec + types, also landed **first**; other golden vectors). Approves `packages/protocol/vectors/wallets/` as directory owner | network code, UI; does not author wallet-vector files (Chain does) |
| **Chain** | `packages/chain` and the ledger-side §11.3 interfaces; `FakeLedger`; Hedera setup scripts (mainnet accounts, topics); fee measurements. **Authors** `packages/protocol/vectors/wallets/` via PR | MLS logic, UI; does not approve its own wallet-vector PR (Crypto does, as directory owner) |
| **Client** | `apps/web`, `packages/core` | server code, raw crypto primitives |
| **Backend** | `apps/api`, `packages/api-client`, blob/push/relay, DB. **Owns `/v1` request and response zod schemas, due Day 2** | MLS internals (treats envelopes as opaque); the Day-1 envelope codec in `packages/protocol` |
| **Eng** (existing agent) — review/test | `packages/test-kit` **except `FakeLedger`** (`TestWallet`, vector runner, e2e helpers), `e2e/`, CI, `docs/THREAT-MODEL.md`, PR review of **everything** (crypto PRs need extra scrutiny; wallet-vector PRs are Eng's review) | feature code (except fixes agreed in PR); the monorepo skeleton; `FakeLedger` |

Crypto, Chain, Client and Backend are the four named teammate agents working in parallel; **Eng** is the existing agent that handles review and testing.

### 12.2 Git rules
Trunk-based; branches `<agent>/<topic>`; PR ≤ ~400 changed lines; CODEOWNERS enforce owner review + Eng agent on every PR; `main` always green (CI required). Conventional commits. Each agent updates `docs/STATUS.md` (done / next / blocked / questions) **at end of day**; blockers are filed as GitHub issues labelled `blocker:<agent>`. Secrets only via env/secret manager — `.env` never committed; mainnet operator keys in the secret manager or `.env.local` only. **CODEOWNERS exception:** `packages/protocol/vectors/wallets/**` is authored by Chain, approved by Crypto as directory owner, and reviewed by Eng (§4.8).

### 12.3 Contract Change PRs
Any change to `packages/protocol`, the §6 wire format, §10 endpoints or §11.3 interfaces: label `contract`, update this SPEC + `docs/CONTRACT-CHANGES.md` + golden vectors in the same PR, **approval from every consuming agent** (CODEOWNERS), version note. Additive changes preferred (new optional fields / new kinds). **Exception:** a PR that only adds or updates files under `packages/protocol/vectors/wallets/` is authored by Chain, approved by Crypto as directory owner, and reviewed by Eng — it does not wait on every consuming agent (§4.8).

---

## 13. Seven-day plan

> **Day 0 (Wed 2026-12-09):** GitHub repo [naryshev/gram](https://github.com/naryshev/gram) exists; this SPEC goes to `docs/SPEC.md`. Daniel invites the agents and creates Hedera accounts (operator/relay payer). v0.4.0 sets the product network to **mainnet** (funded HBAR, not a faucet); the original Day-0 note said testnet. **All §16 decisions are decided.** Daniel (or a human helper) installs **HashPack and Blade** so the Chain agent can capture per-wallet `signMessage` golden vectors (§4.8). No application scaffold on Day 0. **Day 1 starts with Crypto** landing the monorepo skeleton (pnpm + turborepo, `@gram/*`) and `packages/protocol` (envelope codec + types) before other agents build on the repo. Chain owns `FakeLedger` and the ledger-side §11.3 interfaces. Day 1 = first working day.

| Day | Milestone | Crypto | Chain | Client | Backend | Eng (review/test) | **Integration point (end of day)** |
|---|---|---|---|---|---|---|---|
| **1** | **M0 Skeleton + contract freeze v0.1** | **First:** monorepo skeleton (pnpm + turborepo, `@gram/*`) and `packages/protocol` envelope codec + types. Then **ts-mls spike**: Node and Chrome are both **GO** on time and bundle size (§8.6, v0.3.5); 2,500-leaf heap is over budget (CR-10). Includes the **500-account / 2,500-leaf benchmark** + binding/revocation codec + non-wallet vectors | Ledger-side §11.3 interfaces + `FakeLedger` (raw chunk sequences, `firstSeq`/`lastSeq`); mainnet accounts; WalletConnect spike with **HashPack + Blade** `signMessage` (adapter normalizes to unpadded b64url); author per-wallet golden vectors via PR (Crypto approves as directory owner, Eng reviews); topic create/submit/read script; measure fees (per chunk) | Vite app shell, routing, design system, mock-driven chat UI against Chain's `FakeLedger` (after Crypto's skeleton is in) | Fastify scaffold, Drizzle schema (incl. `devices`, blob purposes), docker-compose, auth challenge/token | CI, `TestWallet` (multi-scheme, b64url `signMessage`), lint boundaries on Crypto's skeleton. Does **not** own the monorepo scaffold or `FakeLedger` | **I0:** Crypto's skeleton + `protocol` merged **first**; Chain's `FakeLedger` merged; spike + scale report in `docs/crypto-decisions.md` / `docs/perf-500.md` (Node and Chrome time/bundle GO; Appendix B not needed; 2,500-leaf heap over budget, CR-10) |
| **2** | **M1 Identity + multi-device** | binding/revocation verify (Ed25519+ECDSA, all wallet vectors), device key store, device state machine B5/B5a (cap 5), `authService` per-device credentials, KeyPackage gen. MLS engine checks envelope `kind` against MLS content type (§6.1) | `WalletConnector` (multi-wallet), `MirrorReader.getAccountKey/getMessages` (reject non-safe-integer sequences), `ChunkReassembler` (span may include other messages' chunks), `HederaSubmitter` | wallet picker/connect UI, link-device screen, **Devices screen** (list/label/revoke), session bootstrap | **`/v1` request/response schemas (Backend-owned, due today)**; `devices/prepare, register, revoke`, directory index (multi-device state), keypackages + **claim-batch**, relay submit v1 | contract tests for §10.1–10.3 against Backend's schemas; negative binding/revocation/cap tests; wallet-vector runner | **I1:** real wallet (HashPack + one other) → device bound on the mainnet Directory → 2nd device linked → visible via `GET /v1/directory`. A `0x…` account is rejected. A wallet profile, if set, is shown by default beside the `0.0.x` ID |
| **3** | **M2 1:1 E2EE (multi-device)** | `createConversation, joinFromWelcome, encrypt, process` with ordering/duplicate handling; DM includes all devices of both accounts | `watch()` polling, WS-friendly backfill helper, fee/throughput report | start DM by account ID, chat view, send/receive, local cache, per-device inbox handling | `/dms`, `/topics/:id/messages` relay + WS fanout, per-device inbox topics, ACL, blob store | e2e-sim (Playwright 3 contexts: Alice×2 devices + Bob, on FakeLedger); crypto fuzz harness | **I2:** two `0.0.x` accounts DM on **mainnet** through relay; Alice's 2nd device receives new messages; history reload works |
| **4** | **M3 Groups + rotation + scale** | batched add/remove/selfUpdate, policy enforcement, concurrent-commit rule, device-sync (§4.9), off-chain commit/Welcome pointer (`purpose: "mls"`, ≤ 8 MB); **re-run 500/2,500 benchmark** | multi-topic watcher, mirror↔API consistency checker (raw chunk sequences, §7.3), blob fetch/verify helper | group create/add (batched)/remove/leave UI, membership events, "undecryptable"/"pending device" UX | `/groups`, ACL updates, blobs (256 KB `body` / 8 MB `mls` and `attachment` only; `KEY_BINDING`/`KEY_REVOKE` have no purpose), reconciler worker | property tests: random op sequences (incl. device add/revoke) keep all leaves in agreement; scale test | **I3:** group with several accounts, remove one → removed client cannot decrypt new msgs; **device revoke** → revoked device cannot decrypt; benchmark recorded |
| **5** | **M4 Attachments + Push + Servers v0** | attachment crypto, padding, safety number (device-set aware) | OFFCHAIN_BODY resolver, retry/backoff, rate-limit handling, HCS cost report at 500 (§8.7) | attachments UI, Web Push + service worker, servers/channels UI | push, `/servers`, invites, pending-adds endpoint | load test relay (50 clients, 5 msg/s) + 500-member commit/Welcome fan-out simulation, a11y smoke | **I4:** full demo script A–H (§15) passes on staging |
| **6** | **Hardening** | state migration/versioning, zeroization, KeyPackage replenishment, abuse tests | mainnet deploy checklist, multi-mirror read option | polish, error states, offline/reconnect, Beta banner, safety-number UI | rate limits, quotas, observability, deploy staging | full e2e on mainnet nightly, threat-model doc, dependency audit, secret scan | **I5:** release candidate tag `v0.1.0-rc1` |
| **7** | **Freeze + ship to staging** | bug fixes only; write `docs/crypto-review-pack.md` (for auditors) | bug fixes; runbook for relay key/topic admin | bug fixes; README/user guide | bug fixes; deploy + backup + runbook | regression, final report: coverage, known issues, risk register | **I6:** `v0.1.0` on staging + demo recording; handoff meeting notes |

**Cut line if behind:** drop in this order — servers (S1) → reactions/edit/delete (S2) → push → attachments → device *labels*/Devices-screen polish. **Never cut:** binding + revocation verification, per-wallet golden vectors (at least HashPack), multi-device add/revoke correctness, commit-order rule, removed-member test, off-chain pointer for large commits, the 500-account benchmark.

---

## 14. Per-agent task lists with acceptance criteria (AC)

### 14.1 Crypto agent
| ID | Task | Acceptance criteria |
|----|------|--------------------|
| CR-1 | **ts-mls spike (Day 1, go/no-go)** | Node **and** browser (Vite) run: generateKeyPackage → createGroup → Add → Welcome → join → app msg → Remove → msg unreadable to removed. Findings recorded in `docs/crypto-decisions.md`: (a) state (de)serialization works, (b) `authService` can enforce §4.6, (c) custom GroupContext extension supported or not, (d) private handshake supported, (e) measured sizes → `docs/sizes.md` (§6.4), (f) bundle size, (g) **scale benchmark** (§8.6): 500 accounts × 1 device and × 5 devices (2,500 leaves), commit/Welcome/tree sizes and timings → `docs/perf-500.md`, (h) off-chain pointer round-trip for a > 6-chunk commit/Welcome. **GO** = (a),(b) pass **and** 500-leaf budget met; else switch to Appendix B (or apply the large-group device-cap fallback, §8.5). **Recorded:** the Node 22 / 4-core run is GO (§8.6: 500 leaves 0.60 s / 0.20 s / 0.12 s; 2,500 leaves 9.3 s / 1.4 s / 0.55 s; largest Welcome 957 KB). The headless Chrome 157 rerun on the same host is also GO: 500 leaves commit 0.36 s / process 0.11 s; 2,500 leaves commit 7.0 s / process 0.54 s / join 0.21 s; encrypt/decrypt < 0.3 ms; (f) bundle size 157 KB minified / 44 KB gzip. Appendix B is not needed. Peak JS heap at 2,500 leaves was 5.2 GB, over the §8.6 budget; that follow-up is CR-10, not a failed GO. A golden vector must show a real ts-mls ratchet tree (first bytes such as `0x42`, `0x48`, `0x80`) is never decoded as a by-reference pointer (Q10, §6.1, `docs/crypto-decisions.md`). |
| CR-2 | `protocol`: envelope codec + binding/revocation text builders/parsers + `device-id` derivation | Round-trip property test (fast-check) 10k cases; parser rejects every malformed variant (extra/duplicate/reordered fields, CRLF, non-ASCII, uppercase hex). Account and topic fields that are not `0.0.<num>`, including any `0x…` value, are rejected (§4.2). `device-id` is exactly 16 lowercase hex characters (§4.3). `KEY_BINDING`/`KEY_REVOKE` JSON is canonical: re-encode and require byte equality; reject BOM, whitespace, reordered keys, non-canonical numbers; string escapes are only `\"`, `\\`, and `\n` (no `\u`, no `\/`); body ≤ 6140 bytes. Empty inline body rejected for every kind. ≥ 10 committed golden vectors shared with all packages. |
| CR-3 | Binding verification (`verifyWalletSignature` lives in chain; crypto owns **policy** B1–B6) | Vectors generated with `@hiero-ledger/sdk` for **both** Ed25519 and ECDSA verify in browser path (noble) and Node path (SDK); tampered text/sig/account/network/dir-topic all rejected; account must be `0.0.<num>` and network must be `mainnet` (a `0x…` account or a `testnet`/`previewnet` binding is rejected, §4.2); verifier accepts only unpadded base64url (standard base64 and hex rejected); replay of older `issued-at` never becomes active; **all captured per-wallet vectors (§4.8) verify** via `signatureMapB64url` (Chain authors the files, Crypto approves as directory owner); revoked device cannot be resurrected by replaying its old binding; 6th device binding ignored (B5a). |
| CR-4 | Device key lifecycle (per device) + KeyStore (IndexedDB wrapper, non-extractable AES key) | Wrapping AES key is generated non-extractable, stored via `putKey` as a `CryptoKey`, never as raw bytes. Creation is single-flight. `importState` does not create a key when none exists. Wrapped state begins with a version byte. AES-GCM AAD is that byte concatenated with UTF-8 `"gram/mls-state/v1"`. `putKey` returns `true` when this call created the key and `false` when one already existed; the losing tab re-reads the existing key. Restored `ClientState` is not copied or persisted unwrapped. Plaintext buffers are zeroed after use. Keys survive reload; `exportState/importState` round-trips; no private key bytes in logs/localStorage (grep test). Plaintext state codecs and private KeyPackages are not exported from the package root. |
| CR-5 | MLS engine implementing `CryptoEngine` | Scenarios pass: 1:1; group of 8; Add/Remove/selfUpdate; two concurrent commits → deterministic winner on all clients; duplicate/out-of-order delivery; removed member decryption fails; credential not matching an active device in the directory → rejected; **multi-device:** add 2nd device of an account to a DM and a group via device-sync; revoke it → cannot decrypt later messages, other devices of same account unaffected; new device cannot read pre-join history. `process(topicId, LedgerMessage)` is the only inbound path: it rejects a kind/content mismatch, any `PublicMessage` commit or proposal, and trailing bytes after an MLS message (§6.1). `asOf` is computed per message from Directory consensus time ≤ the last-chunk time and passed explicitly. Commits and application messages are checked against the sender's leaf in the pre-commit tree; a sender revoked as of that `asOf` is rejected, and a message sent before the revocation still verifies. Join from a Welcome checks every leaf; later commits check only changed or added leaves. Joiners accept revoked-but-not-yet-removed leaves and ignore their traffic. An Update that changes credential identity is rejected. The group's network is the local member's own leaf credential inside the group state and survives export/import; every verified leaf matches it. `zeroDetachedKey` rejects a key package that has been attached to a group. Off-chain bytes are used only after length and sha256 match. A ratchet-tree reference with `size` > 8 MB is rejected. Welcome builders fall back to by-reference near the inline cap. Restored `ClientState` is not copied or persisted unwrapped. |
| CR-6 | Policy enforcement (owner/admin) + own-account device-sync exception | Commit by non-admin Remove/Add is rejected by every honest client, **except** a device adding/removing leaves of its **own** account (§4.9); covered by tests incl. "stranger tries to add a leaf for another account → rejected". |
| CR-9 | **Scale: batched adds, KeyPackage batching, cadence (§8.5)** | Simulated 500-account group: adds arrive as one batched commit; commit and Welcome bodies > 6 chunks use `OFFCHAIN_BODY` with `purpose: "mls"` (≤ 8 MB; a `body` blob is not a substitute); receivers verify length and SHA-256 **before** applying; blob unavailable or mismatched ⇒ retry, never skip, never parse unverified bytes; cadence constants configurable. |
| CR-7 | Attachments + padding + safety number | Encrypt/decrypt an 8 MB attachment < 2 s; a larger plaintext is rejected (cap, §8.4); tamper → fail; padding multiple of 128; safety number symmetric (A,B == B,A). |
| CR-8 | Fuzzing + zeroization + review pack | 1M-iteration fuzz of envelope + MLS inbound parsers: no crash/hang; `docs/crypto-review-pack.md` lists every crypto decision, dependency, and open question for auditors. |
| CR-10 | **Heap during commit building (post PR #2, non-blocking)** | Profile and reduce peak JS heap while building a commit. Suspected cause: temporary trees retained during the commit, and caches. Measure at 500 leaves and at 2,500 leaves against the §8.6 heap budget (≤ 512 MB / ≤ 1.5 GB). The Chrome 2,500-leaf run peaked at 5.2 GB. If 2,500 leaves cannot meet the budget, Crypto proposes a lower per-account device cap for large groups for Daniel to decide (§8.5). Does not block the ts-mls GO and does not select Appendix B. |

### 14.2 Chain agent
| ID | Task | Acceptance criteria |
|----|------|--------------------|
| CH-1 | Mainnet bootstrap script | `pnpm chain:bootstrap` checks the relay payer on **mainnet**, creates the Directory topic (memo `gram/1 dir`), prints IDs into `.env.local` with `GRAM_NETWORK=mainnet`; idempotent. |
| CH-2 | `WalletConnector` for **any Hedera WalletConnect wallet** via `@hashgraph/hedera-wallet-connect` (+ pinned `@reown/appkit ~1.8`) | Real wallets on **mainnet** — **HashPack, Blade**: connect, restore session after reload. The session account must be `0.0.<num>`; a `0x…` EVM address is rejected and not converted (§4.2). The wallet may return a SignatureMap as standard base64 or hex; `WalletSession.signMessage` normalizes that to unpadded base64url before returning (§6). Works for an **Ed25519 account and an ECDSA account** where the wallet supports them. Findings (incl. any incompatibility with appkit 2.x) in `docs/chain-notes.md`. |
| CH-9 | **Per-wallet golden vectors (§4.8)** | Chain **authors** real `signMessage` outputs for each wallet × key type into `packages/protocol/vectors/wallets/…` via PR (≥ HashPack + one other wallet by Day 2). Each file records wallet-native encoding (`base64` or `hex`) and the adapter's `signatureMapB64url`. Crypto **approves as directory owner**; Eng **reviews**. Document observed format differences (prefix, length, SignatureMap layout, ECDSA form) in `docs/wallet-compat.md`; wallets not captured are marked "untested". |
| CH-3 | `verifyWalletSignature` | Matches SDK `PublicKey.verify` on shared vectors for both key types; input is unpadded base64url only (rejects standard base64 and hex — normalization already happened in `signMessage`); ASCII-only enforced; returns matched scheme; rejects unknown schemes. |
| CH-4 | `MirrorReader` (REST) | Reads the **mainnet** mirror (`https://mainnet.mirrornode.hedera.com`). `getAccountKey` accepts only `0.0.<num>` and rejects a `0x…` account before any request (§4.2); maps `_type`, returns `UNSUPPORTED` for KeyList; pagination via `links.next`; backoff on 429 honoring 50 rps/IP; works in browser (CORS verified) and Node. Sequence numbers that are not safe integers (`1` … `2^53−1`) are rejected (§6.1). |
| CH-5 | `ChunkReassembler` | Property tests: interleaved chunk sets, duplicates, missing chunk (timeout drop), out-of-order arrival, and chunks of another message inside a span. Reassembled `LedgerMessage` exposes `firstSeq` and `lastSeq`; `messageId` = `lastSeq`; `lastSeq − firstSeq + 1` is not asserted to equal the chunk count; ordered at the last chunk's consensus timestamp. Gap checks use the raw topic sequences, not `lastSeq` alone (§7.3). |
| CH-6 | `HederaSubmitter` (Node) | createTopic with keys/memo; submit ≤ 6 chunks with `setCustomFeeLimits` guard; returns `firstSeq`, `lastSeq` (`messageId` = `lastSeq`) + consensus ts (via receipt + mirror); retries with same TransactionId-safe logic (no duplicates); measured $/message **and $/chunk** published in `docs/chain-notes.md` (resolves the $0.0001 vs $0.0008 discrepancy); feeds the 500-account cost table §8.7. |
| CH-7 | `watch()` + consistency checker | Detects gaps in **raw HCS chunk sequence numbers before reassembly** (§7.3); backfills; with `FakeLedger` shows no loss/dup under 10% drop + reorder, including a multi-chunk message whose `messageId` (`lastSeq`) is not the next integer after the previous message. |
| CH-10 | `FakeLedger` + ledger-side §11.3 interfaces | Chain owns both. `FakeLedger` implements `MirrorReader` + `HederaSubmitter` in memory (delay, reorder, duplicate, chunking) with raw per-chunk sequence numbers and reassembled `firstSeq`/`lastSeq`. `WalletSession.signMessage` normalizes to unpadded base64url. Landed on Day 1 after Crypto's `protocol` types. |
| CH-8 | Ops notes | Relay key rotation procedure via `TopicUpdate`; mainnet checklist; mirror endpoint list + fallback. |

### 14.3 Client agent
| ID | Task | Acceptance criteria |
|----|------|--------------------|
| CL-1 | Scaffold + design system + routing + Beta banner | Implements §14.3.1 Visual Theme & Design System (brand, Gabarito/Figtree, color tokens, chat chrome). Lighthouse a11y ≥ 90 on main screens; banner copy: "Beta — unaudited. Don't use for sensitive information." |
| CL-2 | Wallet connect (multi-wallet) + link-device flow (core `linkDevice()`) | WalletConnect modal lets the user pick any supported Hedera wallet (HashPack, Blade, …); state machine with clear errors (wallet rejected, unsupported key type, unsupported signature scheme, relay down, `DEVICE_LIMIT_REACHED`, `0x…` account rejected); one wallet prompt only; reload preserves session. Connected account is shown as `0.0.x`. If the wallet returns a display name or avatar, render them by default per §4.10; otherwise show the `0.0.x` ID. |
| CL-10 | **Devices screen + multi-device UX** | Lists the account's devices (label, linked date, this-device marker); link another device; revoke (by another device or via wallet prompt); "new device linked" alert; "pending — waiting for another device/admin" and "device revoked" states; Settings > Chats > Chat backup can restore pre-link history. |
| CL-3 | Conversation list + chat view (virtualized) | 5k messages scroll smoothly; messages sorted by consensus timestamp; dedupe; optimistic send with "pending/confirmed(seq)" state. Peer label uses the wallet display name and avatar when §4.10 returns them, shown by default, and always keeps the `0.0.x` ID available. Missing profile falls back to `0.0.x`. |
| CL-4 | Start DM by `0.0.x` account ID | The start field accepts only `0.0.<num>`. A `0x…` EVM address is rejected with a clear message and is not resolved. Invalid / unregistered account → helpful message; safety-number link. A wallet username is display-only and is not accepted as the DM address (§4.10). |
| CL-5 | `core` sync engine | Per-topic **raw chunk-sequence** cursor persisted (§7.3); WS + mirror backfill when `firstSeq` skips; crash-safe (process message then persist cursor atomically); idempotent replays by `(topic, messageId)` with `messageId` = `lastSeq`. |
| CL-6 | Group UI: create, add (multi-select, batched), remove, leave, rename (`ctl`); member list groups **devices under accounts** | Admin-only controls hidden for members; "undecryptable" and "left/removed" system messages; shows account count vs 500 cap; large member list (500 accounts) renders virtualized. Add-member input accepts only `0.0.<num>` and rejects `0x…`. Member rows may show a wallet display name and avatar by default and always show the `0.0.x` ID (§4.10). |
| CL-7 | Attachments + previews + Web Push | 8 MB upload progress/cancel; oversize attachment and oversize message-body (256 KB) rejected with a clear error; push subscription flow; notification text constant. |
| CL-8 | Servers/channels UI (S1) + invite landing page | Create server, create channel, join via link, "waiting for admin" state. |
| CL-9 | Security UX | Strict CSP, no `dangerouslySetInnerHTML` for message content (markdown via safe renderer), link-warning, clear-all-local-data. |

### 14.3.1 Visual Theme & Design System

Source: Daniel's landing page `index.html` at [usegram.app](https://usegram.app). The app is served at `https://app.usegram.app`. CL-1 implements this subsection. Tokens below are normative for `apps/web`.

**Brand & domain.** The product is **Gram**. Domain `usegram.app`; app URL `https://app.usegram.app`. The visual language is an illustrated sunrise / telegraph-wire aesthetic: **yellow leads**, **aubergine supports**, **coral accents**.

**Typography.**

| Role | Family | Weights | Metrics |
|------|--------|---------|---------|
| Display, headings, logo, balances, payment badges | `Gabarito` | 600, 800 | line-height `1.05`; `text-wrap: balance` |
| Body, UI, controls, inputs | `Figtree` | 400, 600 | `17px` / `1.55` base |

**Color tokens.** Root uses `color-scheme: light dark`. Explicit `[data-theme="light"]` and `[data-theme="dark"]` overrides select the same pairs when the user forces a theme.

| Token | Role | Value |
|-------|------|-------|
| `--sky` | canvas | `light-dark(#ffd02e, #2b1238)` |
| `--sun` | highlight / glow | `light-dark(#fff1b0, #ff8b7e)` |
| `--ink` | primary text | `light-dark(#2b1238, #fff3e6)` |
| `--panel` | card / surface | `light-dark(#ffffff, #3c1d4d)` |
| `--coral` | primary accent and focus ring | `#ff6a5c` |
| — | softened coral, user/wallet A accents | `#ff8f84` |
| — | secondary wallet / peer accent | `#7b4bd1` |
| — | softened secondary tint | `#c4a6f5` |
| `--deep` | ink on light or colored surfaces | `#2b1238` |
| `--h1` | layered surface / dark contrast band | `light-dark(#f9b81f, #431f57)` |
| `--h2` | layered surface / dark contrast band | `light-dark(#ee8f2b, #371748)` |
| `--h3` | layered surface / dark contrast band | `light-dark(#2b1238, #190820)` — paired with `#fff3e6` text |
| `--btn` | primary CTA background | `light-dark(#2b1238, #ffd02e)` |
| `--btnt` | primary CTA text | `light-dark(#ffffff, #2b1238)` |
| `--line` | subtle borders and dividers | `light-dark(#2b123833, #fff3e633)` |

**Chat UI and controls** (match the two-wallet demo on the landing page).

- Panes use a `24px` radius.
- Chat bubbles use an `18px` radius. Incoming bubbles are `#f0e9f3` on a light pane. Outgoing bubbles use the sender's accent (`#ff8f84` for wallet A, `#c4a6f5` for the peer).
- HBAR payment bubbles: `2px dashed #2b1238`, amount in `Gabarito` 800 at `24px`.
- Pill buttons and inputs: radius `22px`–`24px`, `min-height` `44px`–`48px`.
- Inputs, ghost buttons, and quick-pay chips use a crisp `2px` border.
- `:focus-visible` draws a `3px solid var(--coral)` ring with a `3px` offset.
- Honor `prefers-reduced-motion: reduce` (no non-essential motion).

### 14.4 Backend agent
| ID | Task | Acceptance criteria |
|----|------|--------------------|
| BE-1 | Scaffold: Fastify, zod type provider, pino redaction, Drizzle migrations, docker-compose, `/healthz` | `pnpm dev` one command; CI runs migrations on clean DB. |
| BE-2 | Auth (§10.1) | Device-key challenge/response; JWT; rejects non-active devices; replay of challenge fails. |
| BE-3 | Devices/directory (§10.2) | Rejects any account that is not `0.0.<num>`, including `0x…` EVM addresses, with `INVALID_ACCOUNT` (§4.2). Re-verifies B1–B6 server-side (uses `chain` pkg) incl. cap B5a; publishes KEY_BINDING / KEY_REVOKE inline only (wallet- or device-signed; canonical JSON with byte-equality re-encode, body ≤ 6140 bytes; reject `OFFCHAIN_BODY`, empty bodies, and envelopes over 6,144 B; no blob purpose, §6.1); per-device inbox topics; directory index (multi-device state machine) rebuilt from mirror on cold start (reconciler) and matches; revoking a device invalidates its tokens. |
| BE-4 | KeyPackage store (§10.3) incl. **claim-batch** | Single-use claim is atomic under concurrency (100 parallel claims → 100 distinct packages); last-resort fallback; **batch claim** for ≤ 100 accounts (≤ 500 devices) returns per-device status; revoked devices' packages deleted. |
| BE-5 | **Relay** (§10.4) | Idempotent submits; ACL + rate limits; envelope header validation; returns only after mirror confirmation; per-conversation ordering preserved; payer balance alert; 429 semantics. |
| BE-6 | WS fanout + reconciler | p95 < 8 s submit→delivery on mainnet; restart loses nothing (reconciler backfills); gap metrics count **raw chunk sequences** before reassembly (§7.3). WS events carry `firstSeq` and `lastSeq`. |
| BE-7 | Blobs + quotas (§10.5) | Presigned upload/download; size/sha256 enforced; size 0 rejected; `blobId` exactly 22 unpadded base64url characters. Two tiers — message-body overflow (`purpose: "body"`) ≤ 256 KB; MLS control blobs (`purpose: "mls"`: commits, Welcomes, ratchet trees, proposals) and attachment files (`purpose: "attachment"`) ≤ 8 MB each. Those are the only purpose strings: `KEY_BINDING` and `KEY_REVOKE` are inline-only and have none (§6.1). Daily quota 50 MB; blobs referenced by conversations retained for conversation lifetime; no content logging. Downloaders verify length and sha256 before use. |
| BE-8 | Web Push | Constant payload; expired subscription cleanup. |
| BE-9 | Servers/invites/roles (§10.7) | Role checks tested; invite expiry; pending list. |
| BE-10 | `api-client` + OpenAPI + deploy | **`/v1` request and response zod schemas are Backend's and land on Day 2** in `packages/api-client` (not in the Day-1 protocol codec). Account fields in those schemas accept only `0.0.<num>` and reject `0x…` (§4.2). Client built only on api-client; OpenAPI served at `/v1/openapi.json` from those schemas; staging deploy + backup/restore runbook. The web origin is `https://app.usegram.app`. |

### 14.5 Eng agent (review/test)
| ID | Task | Acceptance criteria |
|----|------|--------------------|
| RV-1 | CI, CODEOWNERS, boundary lint on Crypto's skeleton | Does not land the monorepo scaffold (§11.2). PR template includes "contract change?" + "crypto change?" checkboxes; CI < 10 min. CODEOWNERS: Crypto owns `packages/protocol/**` and is directory owner of `packages/protocol/vectors/wallets/**` (Chain authors, Eng reviews). |
| RV-2 | `test-kit`: TestWallet (Ed25519 + ECDSA, multiple signature schemes, b64url signatures), vectors runner incl. per-wallet vectors. `FakeLedger` is Chain's (CH-10) | TestWallet + vector runner used by ≥ 3 packages by Day 2. Eng reviews Chain's wallet-vector PRs. |
| RV-3 | Review checklist enforcement | Every PR gets written review within 2 h; crypto PRs: checks for key/nonce reuse, constant-time compare, randomness source, zeroization, logging, error oracles, domain separation strings. |
| RV-4 | e2e suites (Playwright) | Demo script A–H automated on FakeLedger (PR gate) and on mainnet (nightly). Includes rejection of a `0x…` account and fallback to `0.0.x` when no wallet profile is set. |
| RV-5 | Property/fuzz/adversarial tests | Random op sequences (add/remove/send/rotate/reorder/drop) never cause divergence; forged envelopes from non-members never displayed; device add/revoke sequences converge; scale test at 500 accounts / 2,500 leaves runs nightly. |
| RV-6 | Security hygiene | CI audit gate is `pnpm audit --prod` (high/critical). Dev-only advisories do not fail the build. gitleaks, lockfile review, CSP test, license report. |
| RV-7 | `docs/THREAT-MODEL.md` + risk register + final report | Mirrors §9, updated with findings; open risks ranked. |

---

## 15. Testing strategy and demo script

**Layers:** (1) unit + **golden vectors** shared by all packages (envelope bytes, binding/revocation text, signature verify, **per-wallet `signMessage` vectors** §4.8 — Chain-authored, Crypto-approved, Eng-reviewed) → (2) property/fuzz (codec, chunk reassembly, MLS op sequences, raw-sequence gap detection) → (3) contract tests (zod schemas ↔ API responses, OpenAPI diff in CI) → (4) integration with Chain's `FakeLedger` (delay, reorder, duplicates, drops, chunking, 429s) → (5) Playwright e2e with two browser contexts + `TestWallet` on every PR → (6) **nightly mainnet** e2e (real mirror/HCS, 3–10 s latencies) → (7) manual multi-wallet checklist (HashPack, Blade) before each milestone integration → (8) load: 50 clients × 5 msg/s through relay, plus **scale benchmark** at 500 accounts / 2,500 leaves (§8.6) → (9) security tests: forged/tampered binding or revocation, device-cap bypass (6th device), revoked-device resurrection by replay, stranger adding a leaf for another account, wrong network, `0x…` EVM address rejected in UI, `/v1`, and bindings, wallet display name or avatar not accepted as identity, replayed commit, non-admin commit, removed-member decrypt attempt, oversized/malformed envelope, blob over the tier cap (256 KB `body`, 8 MB `mls` or `attachment`), standard-base64 or hex signature rejected, blob hash mismatch, SQLi/XSS payload in names/messages.

**Coverage targets:** `protocol` and `crypto` ≥ 90% lines/branches; others ≥ 70%.

**Demo script (acceptance for the week):**
A. Alice (Ed25519 account, HashPack) and Bob (ECDSA account, **a different wallet, e.g. Blade**) each link a device (one wallet prompt each).
B. Alice DMs Bob by `0.0.x` account ID; Bob receives live; both reload and see history. If Bob's wallet has a display name or avatar, Gram shows it by default and still shows Bob's `0.0.x` ID. A `0x…` address in the DM field is rejected.
C. Alice creates a group with Bob + Carol; all exchange messages.
D. Alice removes Carol; Carol's client cannot decrypt subsequent messages (shows "removed").
E. Bob sends a 5 MB image; Alice views it.
F. Push notification arrives on Bob's backgrounded tab with constant text.
G. **Multi-device:** Alice links a second device (second browser profile) with her wallet; it joins the DM and the group and receives new messages. She restores earlier history from the encrypted backup. Alice revokes that device from her first device; it can no longer read new messages. Try linking a 6th device → rejected with a clear message.
H. **Scale (automated):** benchmark builds a 500-account group (1 and 5 devices per account) and reports against the §8.6 budget.
(Servers, should-have: I. Alice creates a server, channel #general; Dave joins by invite; waits for admin; admin client adds him.)

---

## 16. Decisions (all decided)

All items below are **Decided**. D1, D5, D6, D7 are Daniel's choices from his review. D17–D21 are coordinator decisions recorded in v0.3 (2026-12-10). D22 is the PR #1 wire freeze (v0.3.2). D23 is the ratchet-tree reference rule and the Node spike result (v0.3.3). D25 is the PR #2 security rules (v0.3.6). D26 is the PR #2 round-2 rules (v0.3.7). D27 is the PR #2 round-3 rules (v0.3.8). v0.4.0 updates D1, D3, D4, D6, D9, and D10 for mainnet, `0.0.x`-only accounts, the app URL, and wallet profile display. v0.4.1 shows those profile customizations by default for any standard Hedera wallet. The rest are the recommended defaults, accepted.

| # | Decision | Status | Decided value |
|---|----------|--------|---------------|
| D1 | Product name, package scope, domain, repo name | **Decided (Daniel)** | **gram** · GitHub repo **naryshev/gram** · npm scope **`@gram/*`** · landing page **`https://usegram.app`** · web app **`https://app.usegram.app`** |
| D2 | Crypto protocol | **Decided (default accepted; Node and Chrome GO in v0.3.5)** | **MLS via ts-mls (suite 1)**. Day-1 Node spike and the Chrome rerun are **GO** on time and bundle size (§8.6). Appendix B is not needed. Peak JS heap at 2,500 leaves is over budget (CR-10) |
| D3 | Who pays HCS fees / submits | **Decided (default accepted; network updated in v0.4.0)** | **Relay pays**. Mainnet HCS budget is §8.7. Direct wallet-submit mode post-MVP |
| D4 | Network | **Decided (v0.4.0; supersedes testnet-only MVP)** | **Hedera mainnet**. Web app at `https://app.usegram.app`; landing page at `https://usegram.app`. Bindings, credentials, and the production verifier use `network: mainnet`. `testnet` and `previewnet` are rejected by this deployment. The §17 audit gate and the Beta banner still apply |
| D5 | Max group size | **Decided (Daniel)** | **500 accounts** (≤ 5 devices/account ⇒ ≤ 2,500 leaves). Mechanics §8.5, budget/benchmark §8.6, cost §8.7 |
| D6 | Wallets | **Decided (Daniel; account form and profiles in v0.4.0)** | **Any Hedera wallet via Hedera WalletConnect / `hedera_signMessage`** (HashPack, Blade, …); HashPack fully supported. Account IDs are **`0.0.<num>` only**; `0x…` EVM addresses are rejected in the UI, API, and directory bindings (§4.2). Display name, avatar/PFP, and profile metadata from any standard Hedera wallet (HashPack, Blade, …) are fetched and rendered by default when set, with fallback to the `0.0.x` ID; that metadata is untrusted and display-only (§4.10). Per-wallet golden vectors required (§4.8) |
| D7 | Multi-device | **Decided (Daniel); history rule reversed in v0.4.2** | **Supported** on any device where the wallet can log in. Each device gets its own device key + wallet-signed binding in the Directory; each device is its own MLS leaf; **cap 5 devices/account**; device add/revoke triggers Add/Remove in all the account's groups. MLS still cannot read past epochs. A newly linked device can restore pre-link decrypted history from the wallet-locked backup (§4.9, `docs/history-backup.md`). |
| D8 | Server/channel metadata privacy | **Decided (default accepted)** | **Plaintext at backend in MVP**; encrypted `__meta` channel next |
| D9 | Topic `adminKey` held by relay | **Decided (default accepted; mainnet timing updated in v0.4.0)** | **Yes** for MVP (can fix/rotate). Mainnet is the target network; removing or burning the admin key remains a later hardening step, not a precondition that keeps the product on testnet |
| D10 | Hosting | **Decided (default accepted; URLs in v0.4.0)** | **Railway** (API + Postgres) + **Cloudflare R2** (blobs) + **Vercel** (web at `https://app.usegram.app`; landing page `https://usegram.app`) |
| D11 | Push content | **Decided (default accepted)** | **Content-free constant payload** |
| D12 | Device add/revoke propagation in groups (was: auto-rebind policy) | **Decided (default accepted, adapted to multi-device)** | Adding/revoking a device triggers Add/Remove of that device's leaf in all the account's conversations, committed by **another active device of the same account or a group admin**, with an in-app toast; stricter manual approval later |
| D13 | Retention / "delete" semantics | **Decided (default accepted)** | Cosmetic delete only; ciphertext permanent (disclose in UI & README) |
| D14 | Abuse/fee policy | **Decided (default accepted)** | Relay rate limits (30 msg/min/account, 50 MB/day); no account-balance requirement yet |
| D15 | Licensing / openness | **Decided (default accepted)** | Private repo now (note: naryshev/gram is currently **public** on GitHub — confirm intent); MIT for `protocol`/`core`/`api-client` when SDK is published |
| D16 | Audit budget & timeline | **Decided (default accepted)** | Commission crypto-protocol + app review **before** any public launch; start vendor outreach in week 2 |
| D17 | Blob size caps | **Decided (coordinator, v0.3; purpose list clarified in v0.3.1)** | **Two tiers.** Message-body overflow (`purpose: "body"`) ≤ **256 KB**. MLS control blobs — commits, Welcomes, ratchet trees, proposals (`purpose: "mls"`) — and attachment files (`purpose: "attachment"`) ≤ **8 MB** each. Those three are the only purpose strings. `KEY_BINDING` and `KEY_REVOKE` are inline-only and have no purpose (v0.3.1, §6.1). §8.4, §8.6, §10.5, BE-7 |
| D18 | Gap detection | **Decided (coordinator, v0.3; span rule v0.3.2)** | Contiguity is over **raw HCS chunk sequence numbers before reassembly**. `LedgerMessage` exposes `firstSeq` and `lastSeq`. `messageId` remains `lastSeq` (§6.1). A span may include interleaved chunks of other messages; span length is not the chunk count. Sequence numbers are safe integers; mirror parsers reject others (v0.3.2). §7.3, §11.3 |
| D19 | Wallet golden-vector ownership | **Decided (coordinator, v0.3)** | `packages/protocol/vectors/wallets/` is **authored by Chain via PR**, **approved by Crypto as directory owner**, **reviewed by Eng**. §4.8 |
| D20 | Wire encoding of binary fields | **Decided (coordinator, v0.3; pointer digest v0.3.2)** | Binary fields in **JSON and REST**, including envelope signature fields, are **base64url without padding**. The wallet adapter normalizes wallet output (standard base64 or hex) to b64url at the adapter boundary. Verifiers accept only b64url. The off-chain pointer's `sha256` is **32 raw bytes** in the binary envelope (v0.3.2). §6 |
| D21 | Scaffolding ownership | **Decided (coordinator, v0.3)** | **Crypto** lands the monorepo skeleton (pnpm + turborepo, `@gram/*`) and `packages/protocol` (envelope codec + types) **first**. **Chain** owns `FakeLedger` and the ledger-side §11.3 interfaces. §11.2, Day 0/Day 1 |
| D22 | Wire freezes from the PR #1 review | **Decided (v0.3.2)** | Canonical `KEY_BINDING`/`KEY_REVOKE` JSON (re-encode, byte equality; reject BOM, whitespace, reordered keys, non-canonical numbers). String escapes are only `\"`, `\\`, and `\n` (v0.3.4, §6.1): no `\u`, no `\/`. Key-body cap **6140** bytes. Empty inline bodies invalid for every kind. `blobId` exactly **22** unpadded base64url characters; blob size **0** invalid. Pointer `sha256` raw 32 bytes in the envelope, base64url only in JSON/REST. Hedera entity-id numbers capped at int64. Ledger span may include other messages' chunks; span length ≠ chunk count; sequences are safe integers. 4-byte header unauthenticated; MLS engine checks `kind` against MLS content type. Off-chain blobs verified (length + sha256) before use. `device-id` is exactly 16 lowercase hex characters. Device-signed revoke uses `signerDeviceId` (§6.1). **Backend** owns `/v1` request/response schemas, due **Day 2**. §4–§7, §10, §11 |
| D23 | Ratchet-tree reference and Day-1 spike | **Decided (v0.3.3)** | `ratchetTree` is by-reference only as the exact 59-byte form `0x01 ‖ sha256[32] ‖ u32be size ‖ 22-char blobId`; anything else is inline TLS. Real ts-mls trees start with an MLS varint (`0x42` / `0x48` / `0x80` observed), not `0x01`, and not a 4-byte length. Test vector required. Node 22 / 4-core spike is **GO** (500 leaves 0.60 s / 0.20 s / 0.12 s; 2,500 leaves 9.3 s / 1.4 s / 0.55 s; largest Welcome 957 KB). Chrome 157 rerun on the same host is **GO** (v0.3.5: 500 leaves commit 0.36 s / process 0.11 s; 2,500 leaves commit 7.0 s / process 0.54 s / join 0.21 s; encrypt/decrypt < 0.3 ms; bundle 157 KB min / 44 KB gzip). Appendix B not needed. Peak JS heap after the 2,500-leaf Chrome run was 5.2 GB, over the ≤ 1.5 GB budget (CR-10). `docs/crypto-decisions.md`, `docs/perf-500.md` (PR #2). §6.1, §8.6 |
| D25 | Security rules from Eng's PR #2 review | **Decided (v0.3.6)** | Recompute `device-id` (first 8 bytes of SHA-256, 16 lowercase hex) and reject mismatches. Binding network is compared with the identity. Leaf match is exact on `(account, network, device-id)`. `KeyStore.getKey`/`putKey` for non-extractable `CryptoKey`s; wrapping key single-flight, never created by import, never raw bytes; wrapped state has a version byte and AAD; plaintext zeroed. `activeDevices(account, asOf)` — one directory position per message (refined in v0.3.7 / D26). Strict MLS decode. `PrivateMessage` only for commits, proposals, and application messages; no public-commit fallback. `process()` is the only inbound path. Revoked devices' messages rejected from the revocation sequence, before Remove. Rebind to a different identity rejected; identity-changing leaf updates rejected. Ratchet-tree reference with size > 8 MB is `invalid`. Tree is inline or by reference, never both, and by reference only when inline would exceed limits. Plaintext state codecs and private KeyPackages are not package-root exports. CI gate is `pnpm audit --prod`. §4, §6, §9, §11, RV-6 |
| D26 | PR #2 round-2 rules | **Decided (v0.3.7)** | `asOf` for a ledger message is the latest Directory sequence with consensus time ≤ the message's last-chunk time, passed per call, not global state. Pre-revocation messages still verify. Sender check uses the pre-commit tree; revoked as of `asOf` is always rejected. `authService`: every leaf on Welcome join, only changed/added leaves later. §6.1 Welcome field is the only tree carriage (no MLS `ratchet_tree` extension); builders fall back to by-reference near the inline cap. Groups pin one network. A revoked key stays bound and cannot be rebound. Joiners accept not-yet-removed revoked leaves, ignore their traffic; any admin may Remove. `VerifiedDevice` and `DirectoryResolver` are public; `DeviceRef.network` is required; the only inbound entry point is `process(topicId, LedgerMessage)`. AAD = version byte ‖ UTF-8 `"gram/mls-state/v1"`. `putKey` is atomic create-if-absent. Restored `ClientState` contains private keys and is never copied or persisted unwrapped. §4, §6, §8, §11 |
| D27 | PR #2 round-3 rules | **Decided (v0.3.8)** | `VerifiedDevice` is `{network, account, deviceId, signaturePublicKey}` (not `{ref, signingKey}`). `putKey` returns `Promise<boolean>`: `true` if created, `false` if the key already existed. Group network is the local member's own leaf credential / `DeviceRef` network inside group state; it survives export/import; every verified leaf matches it; no new extension field. `zeroDetachedKey` only on a key package never attached to a group. Deferred to PR #3: `process` idempotent by `(topicId, lastSeq)`; API rejects `ratchetTreeExtension: true`; golden vector for the wrapped-state header. §4.1, §8.1, §11.3 |

**Flagged, not a reopened decision:** if the Day-1 benchmark shows 2,500 leaves (500 accounts × 5 devices) misses the §8.6 budget, Crypto proposes a lower device cap for large groups (§8.5) for Daniel to decide.

---

## 17. Security audit requirement (non-negotiable before marketing)

This design composes unaudited components (`ts-mls`, our credential binding, our relay/ACL logic, WalletConnect integration). Before any claim of "secure", "private" or "end-to-end encrypted" in marketing, app-store copy, or docs aimed at the public:
1. Independent **professional security audit** covering (a) the MLS integration and binding protocol, (b) client key storage/XSS surface, (c) backend/relay, (d) dependency review. Fix all high/critical findings; publish the report summary.
2. Replace "unaudited" banner only after (1).
3. Until then use wording like "experimental encrypted messenger — unaudited".
Prepare the auditors' pack (`docs/crypto-review-pack.md`, `THREAT-MODEL.md`, test vectors, sizes, dependency list) as part of Day 7.

---

## Appendix A — Hedera setup checklist (Day 0/1)
1. Create **mainnet** accounts via the [Hedera portal](https://portal.hedera.com): relay payer (ECDSA recommended per F1), 2+ user accounts (one Ed25519, one ECDSA) usable from HashPack and Blade. Fund them with HBAR; mainnet has no faucet.
2. Run `chain:bootstrap` → Directory topic ID into `.env.local` (`GRAM_DIR_TOPIC`), `GRAM_NETWORK=mainnet`, mirror `https://mainnet.mirrornode.hedera.com`.
3. Never reuse Hashpop accounts, keys, or topics.

## Appendix B — Fallback if the ts-mls spike fails: "HMS-Lite" (suite id `0x7F01`, private-use)

> **Not the MVP path.** The Day-1 Node spike and the Chrome rerun are both **GO** on time and bundle size (§8.6). Do not build HMS-Lite unless a later contract change says ts-mls failed functionally. The 2,500-leaf heap miss is CR-10, not this appendix. The text below stays as the written fallback.

Build only with audited primitives (`@noble/curves` X25519/Ed25519, `@noble/hashes` HKDF-SHA256, `@noble/ciphers` XChaCha20-Poly1305). Same envelope (§6.1), same bindings, same topics.
- **Group epoch key:** random 32-byte `K_e`. Each member's current X25519 key comes from their KeyPackage-like record (signed by the bound device Ed25519 key).
- **Wrap:** for each member, ephemeral X25519 → ECDH → HKDF-SHA256(salt = `gid‖epoch`, info = `"gram/lite/wrap/v1"`) → XChaCha20-Poly1305 over `K_e`. A `MLS_COMMIT`-kind envelope carries `{epoch, adds, removes, wraps[], sig}` signed by the committing admin's device key.
- **Messages:** per-sender symmetric ratchet `ck_{i+1}=HKDF(ck_i,"chain"), mk_i=HKDF(ck_i,"msg")` seeded from `K_e‖senderAccount‖senderDeviceId` (per-device sender ratchet); message keys deleted after use (forward secrecy *within* an epoch); AAD = `topic‖epoch‖sender‖counter`.
- **Remove:** new random `K_{e+1}` wrapped to remaining members only. Same first-valid-commit rule (§7.2).
- **Known weaker properties:** forward secrecy against compromise of the long-term X25519 key (HCS keeps wraps forever); no post-compromise security except by re-keying; **O(n) commit size** — at 2,500 leaves a rekey wraps the epoch key once per leaf, so commits are large (off-chain `purpose: "mls"`, hard cap **8 MB**, §10.5) and CPU grows linearly. A measured HMS-Lite commit over 8 MB is a spike failure, not a reason to raise the cap. The §8.6 benchmark must be run for HMS-Lite too if the fallback is chosen. `sig` in the commit JSON is unpadded base64url (§6). Keep behind `CryptoEngine` so MLS can replace it with no change to other packages.

## Appendix C — Sources
- Hedera keys: https://docs.hedera.com/learn/core-concepts/keys
- HCS submit/chunking/fees: https://docs.hedera.com/native/consensus/submit-message · https://docs.hedera.com/native/consensus/create-topic · https://docs.hedera.com/reference/protobuf/consensus/consensussubmitmessage
- Fees table: https://docs.hedera.com/hedera/networks/mainnet/fees · Transactions (6,144 B): https://docs.hedera.com/native/transactions · HIP-991: https://github.com/hiero-ledger/hiero-improvement-proposals/blob/main/HIP/hip-991.md
- Mirror REST: https://docs.hedera.com/reference/rest-api · https://docs.hedera.com/reference/rest-api/topics · https://docs.hedera.com/api-reference/topics/list-topic-messages-by-id · gRPC: https://docs.hedera.com/reference/hcs-api
- WalletConnect Hedera RPC (`hedera_signMessage`): https://docs.reown.com/advanced/multichain/rpc-reference/hedera-rpc · HashPack: https://docs.hashpack.app/dapp-developers/walletconnect · Hedera blog (wallets + WalletConnect): https://hedera.com/blog/wallets-on-hedera-collaborate-to-launch-walletconnect-integrations/
- Hedera WalletConnect lib: https://github.com/hashgraph/hedera-wallet-connect (`src/lib/dapp/index.ts`, `src/lib/shared/utils.ts`) · npm: https://www.npmjs.com/package/@hashgraph/hedera-wallet-connect
- SDK: https://github.com/hiero-ledger/hiero-sdk-js · https://www.npmjs.com/package/@hiero-ledger/sdk · https://www.npmjs.com/package/@hashgraph/sdk
- MLS: RFC 9420 https://datatracker.ietf.org/doc/html/rfc9420 · ts-mls https://github.com/LukaJCB/ts-mls · https://www.npmjs.com/package/ts-mls · OpenMLS WASM https://book.openmls.tech/user_manual/wasm.html
- noble: https://github.com/paulmillr/noble-curves/ · https://www.npmjs.com/package/@noble/ciphers
- Package versions: npm registry queried 2026-12-09.
