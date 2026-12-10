# Crypto decisions — Day-1 ts-mls spike

Suite stays `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` (`ts-mls` 2.0.0). Scale numbers and the GO verdict are in [perf-500.md](perf-500.md). Sizes are in [sizes.md](sizes.md).

## CR-1 checklist

|                                     | Result                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) state encode/decode             | Pass. `clientStateEncoder` / `clientStateDecoder` round-trip, and the decoded state processes the next commit.                                                                      |
| (b) `authService` enforces §4.6     | Pass. `validateCredentialBatch` requires a `basic` credential, identity `hedera:<net>:<acct>/dev:<16 hex>`, and a signature key on the allow-list. An unregistered key is rejected. |
| (c) GroupContext extension `0xFF01` | Supported. `createGroup({ extensions })` keeps `makeCustomExtension({ extensionType: 0xff01, ... })`. Key packages advertise that extension.                                        |
| (d) private handshake               | Supported. Default commits are `mls_private_message`. `wireAsPublicMessage: true` emits `mls_public_message`.                                                                       |
| (e) sizes                           | [sizes.md](sizes.md)                                                                                                                                                                |
| (f) bundle size                     | Not measured in this spike.                                                                                                                                                         |
| (g) 500 / 2,500 benchmark           | GO. [perf-500.md](perf-500.md)                                                                                                                                                      |
| (h) off-chain pointer               | Pass for the 500-leaf and 2,500-leaf commit and Welcome. Both exceed 6,144 B, frame as `OFFCHAIN_BODY` with a 22-char blob id, and `verifyOffchainBlob` matches.                    |

## Envelope kind is not authenticated (CR-5)

MLS authenticates the framed content, not the gram envelope header. `envelopeKindMatchesMls` decodes the body and requires:

- `MLS_APP` (0x01): private message, content type `application`
- `MLS_COMMIT` (0x02): private or public message, content type `commit`
- `MLS_WELCOME` (0x03): wire format `mls_welcome`

A commit stuffed into an `MLS_APP` envelope fails that check. The functional test covers it. Production `process` must do this before displaying anything.

## Q10 — Welcome tree-by-reference prefix

ts-mls does **not** prefix the ratchet tree with a fixed 4-byte length. It uses the MLS variable-length integer (top two bits select a 1, 2, or 4 byte length). Measured first bytes:

| Leaves | Tree bytes | First byte |
| -----: | ---------: | ---------- |
|      2 |        537 | `0x42`     |
|      8 |      2,171 | `0x48`     |
|    500 |    136,815 | `0x80`     |
|  2,500 |    684,342 | `0x80`     |

`0x01` means “1-byte length, payload length 1”. Nothing we built starts with `0x01`. The smallest tree here is 537 bytes, already in the 2-byte form (`0x40`–`0x7f`).

Spec v0.3.2 (`2abe96d`) still says that leading `0x01` would be the high byte of a huge 4-byte vector length. That sentence does not match ts-mls: the library uses a variable-length integer, and the trees below never start with `0x01`.

**Proposal, no wire change:** in a `MLS_WELCOME` body, the `ratchetTree` field is by-reference only when it is exactly

`0x01 ‖ sha256[32] ‖ u32be size ‖ blobId`

with `blobId` 22 unpadded-base64url characters and `size` ≤ 8 MB. Every other value is a TLS tree. That does not collide with ts-mls output. The spec’s reason (“`0x01` would be the high byte of a huge 4-byte length”) is not how this library encodes the tree; the discriminator is still safe for the reason above.

`@gram/protocol` still returns those bytes opaque. This spike does not change the envelope codec.
