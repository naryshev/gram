# Wallet golden vectors

This directory is intentionally empty. Chain adds the files; Crypto does not author them.

**Path:** `packages/protocol/vectors/wallets/<wallet>/<keytype>.json`

**Ownership (SPEC §4.8, §12.3):** Chain authors these files via PR. Crypto approves as directory owner. Eng reviews. A wallet-vector PR does not wait on every consuming agent.

Capture real `hedera_signMessage` outputs on testnet. A wallet with no vector is untested, not supported. Do not commit simulated signatures here.

Each file:

```json
{
  "wallet": "",
  "walletVersion": "",
  "platform": "extension | mobile | desktop",
  "network": "mainnet | testnet | previewnet",
  "account": "0.0.x",
  "accountKeyType": "ED25519 | ECDSA_SECP256K1",
  "accountPublicKeyHex": "",
  "signedText": "",
  "walletSignatureEncoding": "base64 | hex",
  "walletSignature": "",
  "signatureMapB64url": "",
  "expectedScheme": "hedera-prefix",
  "capturedAt": "",
  "capturedBy": ""
}
```

`walletSignature` is the wallet's native output (standard base64 or hex). `signatureMapB64url` is that output after the wallet adapter normalizes it to unpadded base64url. Verifiers and CI accept only `signatureMapB64url`.
