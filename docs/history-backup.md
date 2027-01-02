# Wallet-locked encrypted chat history backup

A newly linked device can restore decrypted chat history from before it was linked. MLS still cannot read past epochs.

## Why the key is random

A KEK derived from a signature can be re-derived on a new device only when that signature is byte-stable. HashPack ECDSA determinism is unverified. A design where a signature over a server nonce only authorizes download lets the server unwrap the key, so it is unsound.

Gram generates a random 32-byte backup key `K` on the client. Chunks and wrappers are encrypted under `K` or under a KEK that wraps `K`. The server stores opaque blobs. It never receives `K`, a backup signature, or a KEK.

Login signs a server nonce that the server sees. That signature is never backup key material.

## Domain separation

HashPack prefixes every `hedera_signMessage` with `"\x19Hedera Signed Message:\n" + len`. That prefix separates message signatures from transaction signatures. It does not separate Gram login, device binding, and backup messages from each other.

The backup message starts with the ASCII tag `gram/history-backup/v1`, with nothing before it, then the account id and network:

```text
gram/history-backup/v1
account: 0.0.9690555
network: mainnet

Signing this message unlocks your encrypted Gram chat history backup.
It does not move funds or authorize any transaction.
Only approve this if you are using Gram.
```

Login messages start with `gram: sign in`. Binding messages start with `gram: link device`. A unit test checks that none of these texts is a prefix of another. Backup text is ASCII only, because the Hedera length prefix counts UTF-16 units.

## Wrappers

1. **Signature wrapper.** Created only when the wallet signs the backup message twice and the raw signatures match. `KEK = HKDF-SHA256(signature, salt, info gram/history-backup/v1/kek)`. `K` is AES-GCM wrapped under that KEK, with a key-check. If the two signatures differ, Gram records a non-deterministic signer and does not create this wrapper. A later AEAD failure falls through to the other wrappers.
2. **Device handoff.** Always available. An existing device that holds `K` wraps it to the new device's published X25519 key only after the new device's `KEY_BINDING` verifies against the directory. A new device tries this first, with no wallet prompt.
3. **Recovery code.** If the signer is non-deterministic, Gram shows a 32-byte code once. The recovery KEK comes from HKDF of that code. Offered in Settings with a warning that the code is shown once.

After `K` is obtained, the device stores it wrapped under a non-extractable AES-GCM key in IndexedDB, following the KeyStore pattern. The wallet is prompted for backup only from the Restore button or the enable toggle.

## New-device order

1. Device handoff, if another active device has published a wrap. Zero prompts.
2. Signature wrapper, only after the user taps.
3. Recovery code, last.

## UX cost

The determinism check needs two signatures. First enable is two prompts from the same tap when iOS allows it. Otherwise the UI asks for a second tap. This is an open decision for Security and Daniel.

## API

All routes use the access-token account. Account ids are `0.0.N`. No IP or user-agent is stored. Rate limits are per account and device and return 429 with Retry-After. A missing object and another account's object both return the same 404.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/v1/me/history-backup` | Metadata and ETag |
| PUT | `/v1/me/history-backup` | `{ enabled }` |
| DELETE | `/v1/me/history-backup` | Delete index rows in one transaction, then S3 objects, with a retry sweep |
| PUT | `/v1/me/history-backup/chunks` | Idempotent content-addressed put `{ ciphertext, sha256 }` |
| GET | `/v1/me/history-backup/chunks` | List `chunkId`, `seq`, `size`, `createdAt` |
| GET | `/v1/me/history-backup/chunks/:chunkId` | Get one chunk, ETag is the chunk id |
| PUT/GET | `/v1/me/history-backup/wrappers` | Opaque wrapped-key blobs |
| GET | `/v1/me/history-backup/wrappers/:chunkId` | Get one wrapper |
| PUT | `/v1/me/history-backup/wrap-key` | Publish this device's X25519 public key |
| GET | `/v1/me/history-backup/wrap-keys` | List active devices' wrap public keys |

Chunks are at most 1 MiB. Quota is 256 MiB and 2,000 chunks. Over quota returns 413. Stored chunk metadata is size, created_at, and seq, plus the content hash used as the id. Wrapped-key blobs follow the same rule.

## Login hook

```ts
onSignedIn({ accountId, network: "mainnet", deviceId, isNewDevice })
```

The hook only notifies. It never prompts. `isNewDevice` means the device was just bound. Already-linked devices still fire the hook with `isNewDevice: false`.

Signing uses the injected interface:

```ts
signMessage(accountId, bytes, { signal }): Promise<Uint8Array>
```

Chain will add that method to `wallet-connect.ts`. This change does not edit that file.

## Phishing

A malicious dApp can ask for the same backup signature. The leading `gram/history-backup/v1` tag and the funds disclaimer make the prompt specific. Residual risk: a user who approves it on a look-alike site can leak a deterministic signature, which unwraps `K`. The signature is still never sent to Gram's server.

## Security reviewer

- Confirm HashPack signatures of the backup text on a real wallet.
- The two-prompt enable cost is an open product decision.
- Device handoff must keep requiring a verified binding.
- XSS can read IndexedDB backup state, same class as local chat history.
