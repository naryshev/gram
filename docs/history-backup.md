# Wallet-locked encrypted chat history backup

A newly linked device can restore decrypted chat history from before it was linked. MLS still cannot read past epochs.

## Why the key is random

A KEK derived from a signature can be re-derived on a new device only when that signature is byte-stable. HashPack ECDSA determinism is unverified. A design where a signature over a server nonce only authorizes download lets the server unwrap the key, so it is unsound. Feeding a non-deterministic signature into the KDF does not work either, because a new device cannot re-derive the same KEK.

Gram generates a random 32-byte backup key `K` on the client. Chunks and wrappers are encrypted under `K` or under a KEK that wraps `K`. The server stores opaque blobs. It never receives `K`, a backup signature, or a KEK.

Login signs a server nonce that the server sees. That signature is never backup key material.

## Domain separation

HashPack prefixes every `hedera_signMessage` with `"\x19Hedera Signed Message:\n" + len`. That prefix separates message signatures from transaction signatures. It does not separate Gram login, device binding, revoke, and backup messages from each other.

Gram owns the backup text. `buildHistoryBackupUnlockText` in `@gram/crypto` is the single builder. The first line is exactly `HISTORY_BACKUP_HEADER` from `@gram/protocol`, `gram: history-backup v1`. Then the account, network, generation, and key-id lines, then the disclaimer:

```text
gram: history-backup v1
account: 0.0.9690555
network: mainnet
generation: 1
key-id: 11111111111111111111111111111111

Signing this message unlocks your encrypted Gram chat history backup.
It does not move funds or authorize any transaction.
Only approve this if you are using Gram.
```

The text is printable ASCII `0x20`–`0x7E` plus `\n` only. No CR, NUL, or tab. It is at most 4,096 bytes. The header line comes first, and no other line starts with `gram: `. `isHistoryBackupUnlockText` enforces those rules. The KEK path refuses to derive from a signature unless the message passes that validator, and HKDF info includes SHA-256 of the exact message bytes.

Login messages start with `gram: sign in and link device`. Binding messages start with `gram: link device`. Revoke messages start with `gram: revoke device`. A unit test checks that none of these texts, including `gram: history-backup v1`, is a prefix of another.

This pull request does not depend on #107 for the text. It depends only on Chain's adapter function `signHistoryBackupMessage(accountId, gesture, text)`.

## Wrappers

1. **Signature wrapper.** Created only when two wallet signatures of the backup message match. The first tap signs once. The UI then asks the user to tap again to confirm, because a gesture allows exactly one signature and iOS needs a fresh deep link inside that tap. `KEK = HKDF-SHA256(signature, salt, info)` where info includes the account, network, and hash of the exact message. If the two signatures differ, Gram does not create this wrapper and offers a recovery code. If the user cancels the second tap, the backup stays enabled with the device-handoff wrapper, Gram offers a recovery code, and no signature wrapper is created.
2. **Device handoff.** Always available. The new device signs `gram/history-backup/v1/wrap-key` plus account, device id, wrap public key, and key id with its verified device signing key. The sender checks that signature against the key in the directory `VerifiedBinding` before sealing `K`. A server-substituted wrap public key is rejected and nothing is sealed. The device wrap uses AAD and HKDF info that bind version, account, recipient device id, and key id, plus a per-wrap salt.
3. **Recovery code.** Shown once when the signer is non-deterministic or the second tap is cancelled.

After `K` is obtained, the device stores it wrapped under a non-extractable AES-GCM key in IndexedDB. The X25519 wrap secret is stored the same way, not in `localStorage`. Callers that load raw `K` zero it after use.

Re-enable reuses the existing `K` from cache or device handoff. If a backup already exists and this device cannot recover `K`, Gram refuses to mint a competing key.

## New-device order

1. Device handoff, if another active device can verify the signed wrap key. Zero wallet prompts.
2. Signature wrapper, only after the user taps Restore.
3. Recovery code, last.

## UX cost

Two HashPack approvals happen only once, when backup is first enabled: the first tap, then `Tap again to confirm`. Re-enable does not ask for another wallet signature.

Restore and adding another device use device handoff by default and need zero wallet prompts. A wallet signature is used only when the user taps Restore and no other device can hand off `K`. That path asks for one signature.

## API

All routes use the access-token account. Account ids are `0.0.N`. No IP or user-agent is stored. Rate limits are per account and device and return 429 with Retry-After. A missing object and another account's object both return the same 404.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/me/history-backup` | Metadata and ETag |
| PUT | `/v1/me/history-backup` | `{ enabled }` |
| DELETE | `/v1/me/history-backup` | Delete index rows in one transaction, then S3 objects, with a retry sweep |
| PUT | `/v1/me/history-backup/chunks` | Idempotent content-addressed put `{ ciphertext, sha256, keyId }` |
| GET | `/v1/me/history-backup/chunks` | List `chunkId`, `keyId`, `seq`, `size`, `createdAt` |
| GET | `/v1/me/history-backup/chunks/:chunkId` | Get one chunk, ETag is the chunk id |
| DELETE | `/v1/me/history-backup/chunks/:chunkId` | Delete one chunk. A missing chunk returns 204 |
| PUT | `/v1/me/history-backup/wrappers/:slot` | Upsert one wrapper slot |
| GET | `/v1/me/history-backup/wrappers` | List current wrapper slots |
| DELETE | `/v1/me/history-backup/wrappers/:slot` | Delete one slot. A missing slot returns 204. A `manifest:<generation>` slot returns 409 |
| GET | `/v1/me/history-backup/wrappers/:wrapperId` | Get one wrapper by content id |
| PUT | `/v1/me/history-backup/wrap-key` | Publish this device's signed X25519 public key |
| GET | `/v1/me/history-backup/wrap-keys` | List active devices' wrap public keys and signatures |

Chunks are at most 1 MiB. Quota is 256 MiB and 2,000 chunks, and wrapper bytes count toward the byte quota. Over quota returns 413.

Stored fields beyond size, created_at, and seq:
- `chunkId` / `wrapperId`: content hash, required for idempotent GET.
- `slot`: `1:<deviceId>` or `2:<deviceId>` for signature and device wrappers, `recovery` for the recovery wrapper, and `manifest:<generation>` for the manifest.
- `keyId` on chunks: epoch so a new backup key can restart seq without colliding.
- `enabled`: the Settings toggle.
- `generation`: included in the S3 key so a delete cannot sweep a later re-upload.
- `totalBytes`, `chunkCount`, `wrapperCount`, `updatedAt`: quota and ETag.
- wrap-key `deviceId`, `wrapPk`, `wrapSig`, `keyId`: the signed handoff record. The server stores the signature opaquely and does not verify it. The sender verifies it against the directory binding.

List ETags are a hash of the listed ids. PUT, DELETE, wrap-key publish, and sweep take a per-account advisory lock. Quota is reserved before the S3 put. Each upload attempt writes its own S3 key, `history-backup/<account>/<kind>/<sha>/g<generation>/<attemptId>`. The object row records that exact key and attempt id. A PUT that finds the same content still `deleting` returns 409 so the client can retry after the sweep. The sweep deletes only the key it marked and finalizes only that attempt. The client clears its uploaded-conversation set when the server generation changes, so re-enable after DELETE uploads history again.

A wrapper PUT upserts one slot under the account lock. The server swaps the live object, marks the previous object `deleting`, and moves quota from the old object to the new one in that same transaction. Replacing a slot does not consume another place in the 32-slot cap. Wrappers are opaque, so the server cannot tell a signature wrapper, recovery wrapper, or manifest from any other slot. The server refuses to delete the last remaining wrapper slot with 409, unless the whole backup is being deleted. Wrappers are opaque, so that check cannot tell a signature wrapper from a manifest. An authenticated client can still delete other slots. Losing the last usable wrapper or the current manifest is a denial of service only. It does not reveal `K` or chat history.

| State | Meaning | Next |
| --- | --- | --- |
| `pending` | Upload reserved the key. `refcount` is the number of in-flight attempts. `not_before` is 15 minutes ahead. | Commit with a live reservation and current generation becomes `live`. Last failed attempt, or an expired reservation, becomes `deleting`. |
| `live` | The chunk or wrapper row points at this key. | DELETE marks it `deleting` and bumps the account generation. |
| `deleting` | S3 delete is owed. Sweep skips the key while it is live or another pending reservation remains. | Successful S3 delete removes the row. After 8 failed deletes the row becomes `failed`. A new DELETE resets attempts and returns it to `deleting`. |
| `failed` | Sweep gave up, logged the key, and freed any reservation for the current generation. | A new DELETE resets attempts and moves it back to `deleting`. |

Reservations release quota only when their generation is still current. DELETE bumps the generation, so a stale release is a no-op. Sweep collects keys under the account lock, deletes them in S3 outside the lock, then rechecks and finalizes under the lock. Sweep runs once at boot from the cleanup worker.

Each chunk has a random 16-byte `chunkNonce`. The ciphertext is `version[1] || chunkNonce[16] || nonce[12] || ct`. Chunk AEAD binds `(version, account, keyId, generation, chunkNonce)`. The chunk id is `sha256(ciphertext)`. A restored device reuses the existing `keyId` and `K`. The client rejects a server generation lower than the last generation it has seen.

Each generation has one manifest slot, `manifest:<generation>`. The server accepts that slot only for the current generation, and the generation has at most 9 digits. The slot carries a revision. The first write sends `If-None-Match: *`. Later writes send a strong `If-Match` of the form `"<revision>"`. A weak tag such as `W/"2"`, an unquoted revision, or a stale revision returns 412. Direct `DELETE` of a manifest slot returns 409. Manifest slots are removed only by `DELETE /v1/me/history-backup`. Revision stays monotonic for that generation.

The manifest binds `(account, keyId, generation, manifestSeq)` and stores an ordered list of `{ chunkId, chunkNonce, ctLen }`. A device uploads the chunk first, then compare-and-swaps the manifest: read and verify the remote list, keep remote order, append local entries that are not already present, set `manifestSeq` to one more than the greater of the remote sequence and the local floor, and retry on 412 up to 5 times with jittered backoff. The local uploaded flag for a conversation is set only after that append commits. Re-enable without restore reads the remote manifest first.

`manifestSeq` increases within a generation. Restore walks the manifest list, fetches each chunk, checks `sha256(ct) == chunkId` and `len == ctLen`, then decrypts with that entry's `chunkNonce`. A missing chunk, hash or length mismatch, AEAD failure, duplicate `chunkId`, duplicate `chunkNonce`, or rolled-back manifest fails with a clear error. A device that has uploaded or restored keeps a floor of `(generation, manifestSeq, listLen)` and the known chunk ids. It rejects a lower generation, a lower sequence, a shorter list, or a list that neither prefixes nor contains those ids. The floor is never cleared or lowered on a failed restore or a lower-generation response. It moves up only after a fully verified restore or backup, in one write. A verified higher generation may reset the manifest part of the floor. The restore UI shows the generation and last backup time.

A manifest write must send `appendChunkIds`. Omitting the field returns 400 and leaves the manifest unchanged. A write that adds no chunks sends an explicit `[]`. Inside the compare-and-swap transaction the server checks, under the account lock, that each of those chunks is live. If one is missing, the write returns 409 and the client re-uploads and retries. On commit the server records those ids as referenced by the current manifest. Chunk `DELETE` runs in one locked transaction and refuses a chunk that is referenced, not live, or younger than 24 hours. A collector working from a stale manifest therefore cannot delete a chunk that has just been appended. After the manifest commit, orphan GC is best-effort: errors are logged and do not fail the backup. A sync with no new chunks still runs GC, rate-limited. An upload that would exceed quota runs GC first and retries.

Migration `0029b_history_backup_manifest_refs.sql` runs after `0029_history_backup_cas.sql` because `migrate.ts` sorts and records full filenames, and `_` sorts before `b`. Databases that already applied the old `0029` still receive `0029b`. The server cannot read encrypted manifests, so `0029b` inserts a legacy-protect ref at generation `0` for every chunk that already exists. Those chunks are never collected by per-chunk `DELETE` or GC. An owner's `DELETE /v1/me/history-backup` still removes the chunks and their refs. There is no production data for this path: `main` ends at `0023`.

## Security invariants

| # | Invariant | Test | Mutation test |
| --- | --- | --- | --- |
| 1 | Chunk AEAD binds the random `chunkNonce` in the header and AAD. | `packages/crypto/test/history-backup.test.ts` rejects a mismatched nonce | `mutation: chunk AAD binds the header nonce` |
| 2 | Manifest entries are `{ chunkId, chunkNonce, ctLen }`. Restore checks hash and length before decrypt. | `apps/web/test/history-backup-flow.test.ts` rejects a swapped ciphertext | omitted-chunk restore in the same file |
| 3 | A manifest with a duplicate `chunkId` is rejected. | `rejects a manifest with a duplicate chunkId` | `mutation: decrypt rejects a sealed manifest that lists a duplicate chunkId` |
| 4 | A manifest with a duplicate `chunkNonce` is rejected. | `rejects a manifest with a duplicate chunkNonce` | `mutation: decrypt rejects a sealed manifest that lists a duplicate chunkNonce` |
| 5 | CAS append keeps remote order and retries on 412. | API test `returns 412 to the loser of two manifest writes and accepts the merged retry` | web restore after two devices upload |
| 6 | Floor is `(generation, manifestSeq, listLen)` plus known ids. | `rejects an older same-generation manifest served with a chunk prefix` | same test fails if the floor check is removed |
| 7 | Uploaded flag is set only after the CAS append commits. | abandoned upload restore does not include the uncommitted conversation | same test |
| 8 | Client GC deletes only unreferenced chunks older than 24 h. | mid-upload GC test | `mutation: GC must keep an unreferenced chunk younger than 24 h` |
| 9 | Mid-upload protection: a chunk under 24 h is not collected. | `does not let another device GC a chunk that is still inside the 24 h grace window` | `mutation: GC must keep an unreferenced chunk younger than 24 h` |
| 10 | Manifest CAS verifies added chunk ids are live under the account lock. A deleted id is not committed. | API test `rejects a manifest append when the chunk is deleted before commit` | `mutation: manifest append must reject a chunk that is no longer live` |
| 10b | Chunk DELETE refuses ids referenced by the current manifest, and checks age and live state in the same locked transaction. | `refuses to delete a chunk referenced by the current manifest` | `mutation: a stale collector must not delete a chunk that was just appended` |
| 10c | Every manifest PUT sends `appendChunkIds`. Omission returns 400, leaves the manifest unchanged, and does not make a referenced chunk deletable. An explicit `[]` is accepted. | `rejects a manifest PUT that omits appendChunkIds and keeps the referenced chunk` | `accepts a manifest PUT with an explicit empty appendChunkIds` |
| 10d | Chunks stored before manifest refs existed get a generation-0 legacy-protect ref. Per-chunk DELETE and GC refuse those chunks. A full-backup DELETE removes the chunk and its ref. | `refuses per-chunk DELETE of a legacy-protected chunk`, `refuses GC delete of a legacy-protected chunk that is absent from the current manifest`, `lets a full-backup DELETE remove a legacy-protected chunk and its ref` | `does not GC a legacy-protected chunk that is absent from the manifest` |
| 11 | `If-Match` is a strict strong tag. | `rejects a weak or unquoted If-Match on a manifest write` | `mutation: weak If-Match must stay rejected` |
| 12 | Manifest revision is monotonic and the slot cannot be deleted directly. | `refuses to delete a manifest slot and keeps its revision monotonic` | `mutation: deleting a manifest slot must stay blocked` |
| 13 | Floors never clear or move down on a failed restore, a lower generation, or any error. They move up only after a fully verified restore or backup, in one write. A higher generation may reset the manifest floor only after that generation is verified. | `keeps the floor unchanged after a lower generation and a later older manifest` | `mutation: a failed lower-generation restore must not clear the manifest floor` |
| 14 | Wrapper DELETE and replacement PUT take the same account lock and recompute slot count and bytes from live rows. | `keeps wrapper counters equal to live rows when DELETE races a replacement PUT` | `mutation: wrapper DELETE and replacement PUT must recompute live slot counters` |

Wrapper count and wrapper bytes are recomputed from the live slot rows inside the same account-locked transaction as a slot PUT or DELETE. Identical ciphertext may be stored in two slots.

A fresh device that restores only from the server still trusts the first generation and the first manifest the server reports. Device handoff carries `(generation, keyId)` inside the AEAD wrap. That protects the payload from modification, and it does not stop the server from replaying an older authentic wrap to a fresh device. A device with a stored floor rejects a lower generation. The recommended follow-up is to anchor `(generation, keyId, manifestSeq)` in a signed record on the account HCS directory topic and verify it with the directory bindings.

## Login hook

```ts
onSignedIn({ accountId, network: "mainnet", deviceId, isNewDevice })
```

The hook only notifies. It never prompts. `isNewDevice` means the device was just bound. Already-linked devices still fire the hook with `isNewDevice: false`.

Signing calls the adapter from #107:

```ts
signHistoryBackupMessage(accountId, createWalletGesture(accountId, "history-backup"), text)
```

`createWalletGesture(accountId, "history-backup")` runs synchronously at the top of each tap handler, before any await. The token lasts 5 seconds and is bound to that account and the history-backup purpose. Each token allows one signature, so the confirm step creates a new token. If the adapter rejects the text or gesture, the UI says `tap again`. The text must be printable ASCII plus `\n`, at most 4096 bytes, start with `gram: history-backup v1\n`, and have no other `gram: ` header line. `HISTORY_BACKUP_HEADER` comes from `@gram/protocol`. This change does not edit `wallet-connect.ts`.

#106, #107, and #108 are on main. This schema is migration 0024, after #108's 0023.

## Phishing

A malicious dApp can ask for the same backup signature. The `gram: history-backup v1` header and the funds disclaimer make the prompt specific. Residual risk: a user who approves it on a look-alike site can leak a deterministic signature, which unwraps `K`. The signature is still never sent to Gram's server.

## Security reviewer

- The server cannot choose the wrap public key. Handoff seals `K` only after the recipient device signature verifies against the directory binding.
- The wrap secret and `K` are wrapped under non-extractable IndexedDB keys.
- Device wraps bind version, account, recipient device id, and key id.
- Re-enable reuses `K` and `keyId` and uploads only new local history.
- Chunk decrypt uses the `chunkNonce` stored in the blob and listed in the manifest.
- A signature unwraps `K` only for the exact backup message bytes.
- Cancelling the second tap leaves device handoff in place and offers a recovery code. It does not create a signature wrapper.
- Two HashPack approvals are required only on first enable. Restore defaults to device handoff with zero prompts.
- XSS can read IndexedDB backup state, same class as local chat history.
