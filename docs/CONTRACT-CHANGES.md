# Contract changes

Record of names and shapes other packages should code against. Spec v0.3.4 is the name record for this list. The wire text for the ratchet tree is the v0.3.3 rule. This file does not edit `docs/SPEC.md`.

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

`ctl.op` is a `string`. The closed list (`leave`, `rename`, `policy.update`) is provisional and is not frozen (spec v0.3.4). `encodeAppMessage` and `decodeAppMessage` stay out of the public entry and out of the package build (`dist/app-message.*` is not emitted). A later amendment defines the codec, including additive optional fields and a cap on `edit.body`.

## `DeviceRef`

`DeviceRef` carries `network` (`"mainnet" | "testnet" | "previewnet"`) along with `account` and `deviceId`.

## Directory

`DirectoryResolver.activeDevices(account, asOf)` takes the directory sequence the check is performed at. Every binding check uses that sequence. A later revocation is not visible to an earlier `asOf`.

## KeyStore

`KeyStore` keeps `get` / `put` / `del` for bytes and adds `getKey` / `putKey` for a non-extractable `CryptoKey`. The AES-256-GCM wrapping key is created with `generateKey(..., false)` and stored as a `CryptoKey`, not as raw bytes. Creation is single-flight per store. Import reads the key and does not create one. Wrapped state is `version ‖ iv[12] ‖ ciphertext` with AAD `gram/mls-state/v1`.

## MLS decode

MLS decode is strict: a message that does not consume every byte is rejected. Private messages are accepted only through `acceptMlsPayload`, which runs the envelope kind check. Public commits and public proposals are rejected. There is no public-message fallback. `CryptoEngine.process` uses that path (`processEnvelope`).

## Welcome ratchet tree (v0.3.3)

Approved exports:

- `RATCHET_TREE_REFERENCE_BYTES`
- `classifyRatchetTree`
- `encodeRatchetTreeReference`
- `RatchetTreeField`

A reference is only the exact 59-byte form `0x01 ‖ sha256[32] ‖ u32be size ‖ 22-char blobId` with `size` ≥ 1 and `size` ≤ 8 MB. The same shape with `size` > 8 MB is `form: "invalid"`, and the caller rejects it. Every other byte string is inline TLS.

A Welcome's `ratchetTree` field is either that reference or the inline TLS tree, never both. The reference is used only when the inline welcome body would exceed 6,144 bytes, and then the TLS tree is omitted. `WelcomeBody.ratchetTree` stays the raw bytes. `decodeWelcomeBody` runs before the MLS kind check.
