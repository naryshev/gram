import { ed25519 } from "@noble/curves/ed25519.js";
import { createNotifyClient, deriveSigningKeyId } from "@gram/notify-sdk";

const baseUrl = process.env.GRAM_API_URL ?? "http://127.0.0.1:3000";
const dappId = process.env.GRAM_DAPP_ID;
const apiKey = process.env.GRAM_NOTIFY_API_KEY;
const signingKeyHex = process.env.DAPP_SIGNING_PRIVATE_KEY_HEX;
const recipientAccount = process.env.RECIPIENT_ACCOUNT;
const mirrorUrl = process.env.HEDERA_MIRROR_URL ?? "https://mainnet.mirrornode.hedera.com/api/v1";

if (!dappId || !apiKey || !signingKeyHex || !recipientAccount) {
  console.error(
    "Set GRAM_DAPP_ID, GRAM_NOTIFY_API_KEY, DAPP_SIGNING_PRIVATE_KEY_HEX, and RECIPIENT_ACCOUNT",
  );
  process.exit(1);
}

const privKey = Buffer.from(signingKeyHex, "hex");
const pubKey = ed25519.getPublicKey(privKey);

const client = createNotifyClient({
  baseUrl,
  dappId,
  apiKey,
  signer: {
    keyId: deriveSigningKeyId(pubKey),
    async sign(message) {
      return ed25519.sign(message, privKey);
    },
  },
  async resolveAccountKey(account) {
    const res = await fetch(`${mirrorUrl}/accounts/${account}`);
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
  to: recipientAccount,
  content: {
    category: "service",
    title: "Demo alert",
    body: "This notification was sealed end-to-end with @gram/notify-sdk.",
    url: null,
  },
});

console.log("Delivered:", receipt);
