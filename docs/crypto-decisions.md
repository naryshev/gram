# Crypto decisions — Day-1 ts-mls spike

Suite stays `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (`ts-mls` 2.0.0). Scale numbers and the GO verdict are in [perf-500.md](perf-500.md). Sizes are in [sizes.md](sizes.md).

## CR-1 checklist

|                                     | Result                                                                                                                                                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) state encode/decode             | Pass. `clientStateEncoder` / `clientStateDecoder` round-trip, and the decoded state processes the next commit.                                                                                                                    |
| (b) `authService` enforces §4.6     | Pass. The device-id is `deriveDeviceId` of the signature key. The check is at an explicit directory `asOf`, includes the network, and a group is pinned to one network. A revoked sender is rejected against the pre-commit tree. |
| (c) GroupContext extension `0xFF01` | Supported. `createGroup({ extensions })` keeps `makeCustomExtension({ extensionType: 0xff01, ... })`. Key packages advertise that extension.                                                                                      |
| (d) private handshake               | Supported. `process` rejects public commits, public proposals, and standalone proposal messages. A private commit inside an `MLS_APP` envelope is rejected.                                                                       |
| (e) sizes                           | [sizes.md](sizes.md)                                                                                                                                                                                                              |
| (f) bundle size                     | esbuild, browser, minified `@gram/crypto` including `ts-mls`: 157,274 bytes, gzip 43,610. Not a Vite app measurement.                                                                                                             |
| (g) 500 / 2,500 benchmark           | GO. [perf-500.md](perf-500.md)                                                                                                                                                                                                    |
| (h) off-chain pointer               | Pass for the 500-leaf and 2,500-leaf commit and Welcome. Both exceed 6,144 B, frame as `OFFCHAIN_BODY` with a 22-char blob id, and `verifyOffchainBlob` matches.                                                                  |

## Envelope kind is not authenticated (CR-5)

MLS authenticates the framed content, not the gram envelope header. `envelopeKindMatchesMls` decodes the body and requires:

- `MLS_APP` (0x01): private message, content type `application`
- `MLS_COMMIT` (0x02): private message only, content type `commit`. A public commit is rejected.
- `MLS_WELCOME` (0x03): wire format `mls_welcome`

A private commit stuffed into an `MLS_APP` envelope fails that check. `test/review.test.ts` covers that case, and the public-commit case. `process(topicId, LedgerMessage)` is the only inbound entry.

## Q10 — Welcome tree-by-reference prefix

ts-mls does **not** prefix the ratchet tree with a fixed 4-byte length. It uses the MLS variable-length integer (top two bits select a 1, 2, or 4 byte length). Measured first bytes:

| Leaves | Tree bytes | First byte |
| -----: | ---------: | ---------- |
|      2 |        549 | `0x42`     |
|      8 |      2,187 | `0x48`     |
|    500 |    136,659 | `0x80`     |
|  2,500 |    685,995 | `0x80`     |

`0x01` means “1-byte length, payload length 1”. Nothing we built starts with `0x01`. The smallest committed tree is 549 bytes, already in the 2-byte form (`0x40`–`0x7f`). An earlier run measured 537 bytes for 2 leaves; the first byte stayed `0x42`.

Spec v0.3.3 (`92a0f4d`) accepts that rule. `classifyRatchetTree` returns a reference only for the exact 59-byte form `0x01 ‖ sha256[32] ‖ u32be size ‖ blobId` with `size` ≥ 1 and a canonical 22-character blob id. A short or long `0x01` prefix, a bad blob id, and `size` 0 stay inline TLS.

Committed trees in `packages/crypto/vectors/ratchet-trees/` (2, 8, 500, and 2,500 leaves) classify as TLS. Their first bytes are `0x42`, `0x48`, `0x80`, and `0x80`. Lengths move a little with KeyPackage lifetime; the first byte does not enter `0x01`. Near-miss bytes are in `packages/protocol/vectors/ratchet-tree.json`. The Welcome body still returns the field as raw bytes; callers classify them. Commits that feed a `WelcomeBody` set `ratchetTreeExtension: false`, so the tree is carried once, in that field.

## State buffers

ts-mls `decodeState` keeps views into the buffer it was given. `ClientState.signaturePrivateKey` and the private-path keys are those views, and a newer state can share them with the previous one. That buffer is the live secret. Do not copy it elsewhere and do not zero it. The buffer `exportWrappedState` gets from `encodeState` is not aliased; that one is zeroed in a `finally` block. `zeroDetachedKey` is a package-root export. It zeroes a key package that was never joined. `openGroup` and `joinFromWelcome` record that package, and `zeroDetachedKey` throws if it is called afterwards, because ts-mls aliases those arrays into the live signing key. The group's network is the network in our own leaf's credential. It is not kept in a process-global map and it is not written into the `0xFF01` extension. A restored device reloads private keys with `restoreDevice`; `joinFromWelcomeBody` decodes the Welcome tree so callers do not import ts-mls ratchet-tree internals.
