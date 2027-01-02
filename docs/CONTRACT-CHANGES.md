# Contract changes

Record of names and shapes other packages should code against. Spec v0.3.4 named the PR #1 surface. The additions below are the v0.3.8 decisions implemented on this branch. This file does not edit `docs/SPEC.md`.

## Names

`buildBindingText` / `parseBindingText` take and return `BindingInput`. `buildRevocationText` / `parseRevocationText` take and return `RevocationInput`. Those are the names. Do not introduce a second pair.

## `EnvelopeKind`

`EnvelopeKind` is both of these, and they match:

- a const object: `MLS_APP` `0x01`, `MLS_COMMIT` `0x02`, `MLS_WELCOME` `0x03`, `KEY_BINDING` `0x10`, `KEY_REVOKE` `0x11`
- a type: `0x01 | 0x02 | 0x03 | 0x10 | 0x11`

The §11.3 snippet shows only the type. Call sites may use `EnvelopeKind.MLS_APP` or the numeric literal.

## `ProtocolError`

Encoders throw `ProtocolError`. Decoders return `null`.

`ProtocolError.code` is `"malformed"` or `"oversize"`. No other code.

## `AppMessage`

The package root exports the `AppMessage` type, which `CryptoEngine.encrypt` and `ProcessResult` use (§11.3).

`ctl.op` is a `string`. The closed list (`leave`, `rename`, `policy.update`) is provisional and is not frozen (spec v0.3.4). The `AppMessage` type lives in `types.ts`. `encodeAppMessage` and `decodeAppMessage` stay out of the public entry and out of the package build (`dist/app-message.*` is not emitted). A later amendment defines the codec, including additive optional fields and a cap on `edit.body`.

## `DeviceRef`

`DeviceRef` carries `network` (`"mainnet" | "testnet" | "previewnet"`) along with `account` and `deviceId`. A group is single-network. That network is the network in our own leaf's credential, and every verified leaf must match it. It is not stored in process memory and it is not written into the `0xFF01` policy extension. A device from another network is rejected. Reusing a group id on another network does not collide.

## Directory

`VerifiedDevice` and `DirectoryResolver` are public protocol types.

`VerifiedDevice` is the flat object `{ network, account, deviceId, signaturePublicKey }`. That is the v0.3.8 §11.3 shape. It is not nested as `{ ref: DeviceRef, signingKey }`.

`DirectoryResolver.activeDevices(account, asOf)` takes the directory sequence the check is performed at. For a ledger message, `asOf` is the latest directory sequence whose consensus timestamp is ≤ that message's last-chunk consensus timestamp. It is an argument to `process`, not a field on the client. A revoked key stays bound and cannot be rebound.

## KeyStore

`KeyStore` keeps `get` / `put` / `del` for bytes and adds `getKey` / `putKey` for a non-extractable `CryptoKey`. `putKey(name, key): Promise<boolean>` is create-if-absent: it returns `false` when the slot is already filled, and the losing caller re-reads that key. It does not return `Promise<void>`. The AES-256-GCM wrapping key is created with `generateKey(..., false)`. Import reads the key and does not create one. Wrapped state is `version ‖ iv[12] ‖ ciphertext`. The AAD is that version byte followed by UTF-8 `gram/mls-state/v1`.

## MLS decode

MLS decode is strict: a message that does not consume every byte is rejected. `process(topicId, LedgerMessage)` is the only inbound entry. It runs the kind check, accepts private messages only, and rejects standalone proposal messages as well as public commits and public proposals. There is no public-message fallback. The sender leaf is checked on the pre-commit tree. At join, every leaf is checked, and a revoked-but-not-removed leaf does not block the join. Later commits check the leaves that operation changes.

## Welcome ratchet tree (v0.3.3)

Approved exports:

- `RATCHET_TREE_REFERENCE_BYTES`
- `classifyRatchetTree`
- `encodeRatchetTreeReference`
- `RatchetTreeField`

A reference is only the exact 59-byte form `0x01 ‖ sha256[32] ‖ u32be size ‖ 22-char blobId` with `size` ≥ 1 and `size` ≤ 8 MB. The same shape with `size` > 8 MB is `form: "invalid"`, and the caller rejects it. Every other byte string is inline TLS.

A Welcome's `ratchetTree` field is either that reference or the inline TLS tree, never both. The reference is used only when the inline welcome body would exceed 6,144 bytes, and then the TLS tree is omitted. `WelcomeBody.ratchetTree` stays the raw bytes. `decodeWelcomeBody` runs before the MLS kind check.

## PR #3 (`@gram/crypto`)

`zeroDetachedKey` is a package-root export. It zeroes a key package that was never attached to a group and throws if `openGroup` or `joinFromWelcome` already attached that package.

`process` is idempotent by `(topicId, lastSeq)` for one local member of one group. The in-memory key is `groupId ‖ leafIndex ‖ topicId ‖ lastSeq` on that `SpikeContext`. Two members sharing a context both apply the same delivery. A redelivered pair for the same member returns the current state unchanged and does not apply the message again. The seen-set is not written by `exportWrappedState` / `importWrappedState`; a fresh context starts empty, and callers still persist HCS cursors.

`createCommit` is exported from `@gram/crypto`. `ratchetTreeExtension: true` is rejected. Welcome trees use only the §6.1 field.

Restore-capable entry points, so a caller with persisted device keys does not call ts-mls `createGroup` / `joinGroup` or import `ts-mls` ratchet-tree internals:

- `takeDeviceSecret(material)` returns `{ publicPackage, privatePackage }` for persistence. The three private-key buffers are copies.
- `restoreDevice(ctx, { account, publicPackage, privatePackage })` reloads those keys. Network, account, and device-id come from the key-package credential. Private-key buffers are copied and checked: X25519 keys are 32 bytes, the Ed25519 sign key is 32, 48, or 64 bytes, none are all-zero, and the sign key must match the key-package public key.
- `decodeRatchetTree(bytes)` decodes a TLS ratchet tree, rejects trailing bytes, and rejects an empty buffer or a buffer larger than 8 MB.
- `joinFromWelcomeBody({ ctx, welcomeBody, joiner, asOf, treeBytes? })` joins from a §6.1 WelcomeBody. An inline tree is decoded here. A 59-byte reference requires `treeBytes`, checked against the reference hash and size.

`joinFromWelcome` derives the joiner network from the joiner key package, not from `DeviceMaterial.network`.

## `@gram/ledger` vs `@gram/chain`

The browser-safe ledger package is `@gram/ledger` (`packages/ledger`). It holds `FakeLedger`, the mainnet `MirrorReader`, HCS chunk framing, `ChunkReassembler`, and `watch()` / gap backfill. It depends only on `@gram/protocol` and does not import `@hashgraph/sdk` or `@hiero-ledger/sdk`.

The Node-only `@gram/chain` package (`packages/chain`) remains the home for `HederaSubmitter`, `verifyWalletSignature`, and WalletConnect. That split is intentional so `apps/web` can read the mirror and run `FakeLedger` tests without pulling the Hedera SDK into the browser bundle. Spec §11.2 still names the Chain-owned surface `packages/chain`; `@gram/ledger` is the isomorphic subset of that surface.

## WIRE CHANGE — HBAR payment app message (additive)

`t: "hbar"` application messages keep the existing required fields `v`, `t`, `id`, `transactionId`, and `tinybars` (integer tinybars as a decimal string). New optional fields, ignored by older clients:

- `from`: native `0.0.x` payer
- `to`: native `0.0.x` receiver
- `network`: `"mainnet"`. Any other value, including `"testnet"`, is rejected and is not decoded as a payment.
- `status`: `"pending" | "confirmed" | "failed"` — advisory only. Recipients never trust this field and independently verify the transaction on the Hedera mainnet mirror node.

Old clients that only read `transactionId` and `tinybars` continue to decode the message. Unknown extra fields are ignored. A missing optional field is treated as the previous two-party DM inference (MLS sender is the payer).

`@gram/ledger` adds `parseHederaTransactionId`, `normalizeMirrorTransactionId`, `parseMirrorTransactionBody`, and `RestMirrorReader.getTransaction`. These are additive helpers for `/api/v1/transactions/{txId}` lookups.

## History backup (D7 reversal)

New devices can restore chat history from before they were linked. See `docs/history-backup.md`.

`@gram/crypto` exports the backup message builder, signature comparison, chunk AEAD, wrapper helpers, merge, and restore helpers. The backup message starts with `HISTORY_BACKUP_HEADER` from `@gram/protocol` (`gram: history-backup v1`). The adapter signs that text only through `signHistoryBackupMessage(accountId, createWalletGesture(accountId, "history-backup"), text)`.

`@gram/api-client` adds content-addressed `/v1/me/history-backup` chunk and wrapper routes. Every route is scoped to the access-token account. Chunks can be deleted with `DELETE /v1/me/history-backup/chunks/:chunkId`. Manifest writes use `If-None-Match: *` or a strong `If-Match: "<revision>"`, and must send `appendChunkIds`. Omitting that field returns 400. A write that adds no chunks sends `[]`. The server commits the manifest only if those chunks are live. `DELETE` of a chunk referenced by the current manifest, or protected by a generation-0 legacy ref, returns 409. `DELETE` of `manifest:<generation>` returns 409. `DELETE /v1/me/history-backup` removes legacy-protected chunks and their refs. Migration `0029b_history_backup_manifest_refs.sql` stores the referenced ids and backfills legacy-protect refs.

`@gram/crypto` chunk ciphertext is `version || chunkNonce[16] || nonce[12] || ct`. The manifest payload is `{ v, manifestSeq, chunkCount, chunks: [{ chunkId, chunkNonce, ctLen }] }`. Duplicate chunk ids or chunk nonces are rejected.

The backup key is random. A signature wrapper is stored only after two matching signatures. The signature is never sent to the server.
