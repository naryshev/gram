# Contract changes

Record of names and shapes in `@gram/protocol` that other packages should code against. Spec v0.3.3 (`92a0f4d`) is the wire contract. This file does not change it.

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

`encodeAppMessage` and `decodeAppMessage` stay inside the package. They are not part of the public entry. The §6.3 codec ships later, with its own amendment.

## Welcome ratchet tree (v0.3.3)

`classifyRatchetTree` is public. A reference is only the exact 59-byte form with `size` ≥ 1 and a canonical 22-character blob id. Every other byte string is inline TLS. `WelcomeBody.ratchetTree` stays the raw bytes.
