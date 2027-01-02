# @gram/notify-sdk

TypeScript SDK for the Gram Notifications API v1. Seals notifications end-to-end to each recipient device's verified X25519 key using RFC 9180 HPKE (`HPKE-v1-0020-0001-0001`: DHKEM-X25519 / HKDF-SHA256 / AES-128-GCM). The Gram server never sees plaintext `category`, `title`, `body`, or `url`.

## Quickstart

```ts
import { ed25519 } from "@noble/curves/ed25519.js";
import { createNotifyClient, deriveSigningKeyId } from "@gram/notify-sdk";

const signingPrivateKey = Buffer.from(process.env.DAPP_SIGNING_PRIVATE_KEY_HEX!, "hex");
const signingPublicKey = ed25519.getPublicKey(signingPrivateKey);

const client = createNotifyClient({
  baseUrl: "https://api.usegram.app",
  dappId: process.env.GRAM_DAPP_ID!,
  apiKey: process.env.GRAM_NOTIFY_API_KEY!,
  signer: {
    keyId: deriveSigningKeyId(signingPublicKey),
    async sign(message) {
      return ed25519.sign(message, signingPrivateKey);
    },
  },
  async resolveAccountKey(account) {
    const res = await fetch(`https://mainnet.mirrornode.hedera.com/api/v1/accounts/${account}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { key?: { _type?: string; key?: string } };
    if (data.key?._type === "ED25519" && data.key.key) {
      return { type: "ed25519", publicKeyHex: data.key.key };
    }
    if (data.key?._type === "ECDSA_SECP256K1" && data.key.key) {
      return { type: "ecdsa", publicKeyHex: data.key.key };
    }
    return null;
  },
});

const receipt = await client.send({
  to: "0.0.9690555",
  content: {
    category: "service",
    title: "Swap settled",
    body: "Your HBAR/USDC swap completed.",
    url: "https://app.example.com/tx/123",
  },
});
console.log(receipt.notificationId, receipt.acceptedAt);
```

## Security model

- **Ciphertext-only server:** `category`, `title`, `body`, `url`, and the inner Ed25519 sender signature are padded to fixed buckets (`512/1024/2048/4592` bytes) and sealed per device with HPKE `HPKE-v1-0020-0001-0001`.
- **Registry-verified identity:** Recipients open notifications via `openNotification()`, which verifies the approved registry entry, wallet registration signature against Mirror Node, signing key PoP, HPKE info/AAD bindings, strict unpadding, canonical JSON, inner Ed25519 signature (`zip215: false`), and `url` domain match.
- **No redirects with credentials:** `createNotifyClient` uses `redirect: "error"` and never auto-retries non-idempotent requests. Use `prepare()` + `submit()` to safely retry the exact same request within 24 h.
