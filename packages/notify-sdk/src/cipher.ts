import { Aes128Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { NOTIFY_HPKE_SUITE } from "@gram/api-client";
import { isUsableX25519Key } from "./curves.js";
import { NotifyError } from "./errors.js";

export interface NotifyCipher {
  readonly suite: typeof NOTIFY_HPKE_SUITE;
  seal(input: {
    recipientPublicKey: Uint8Array;
    info: Uint8Array;
    aad: Uint8Array;
    plaintext: Uint8Array;
  }): Promise<{ enc: Uint8Array; ct: Uint8Array }>;
  open(input: {
    recipientPrivateKey: Uint8Array;
    enc: Uint8Array;
    info: Uint8Array;
    aad: Uint8Array;
    ct: Uint8Array;
  }): Promise<Uint8Array>;
}

const hpkeSuite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes128Gcm(),
});

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export const hpkeNotifyCipher: NotifyCipher = {
  suite: NOTIFY_HPKE_SUITE,

  async seal(input) {
    if (!isUsableX25519Key(input.recipientPublicKey)) {
      throw new NotifyError("INVALID_RECIPIENT_KEY", "recipient X25519 public key is invalid");
    }
    const rpk = await hpkeSuite.kem.deserializePublicKey(toArrayBuffer(input.recipientPublicKey));
    const sender = await hpkeSuite.createSenderContext({
      recipientPublicKey: rpk,
      info: toArrayBuffer(input.info),
    });
    const ct = await sender.seal(toArrayBuffer(input.plaintext), toArrayBuffer(input.aad));
    return {
      enc: new Uint8Array(sender.enc),
      ct: new Uint8Array(ct),
    };
  },

  async open(input) {
    if (input.recipientPrivateKey.length !== 32 || input.enc.length !== 32) {
      throw new NotifyError("DECRYPTION_FAILED", "invalid HPKE key or enc length");
    }
    if (!isUsableX25519Key(input.enc)) {
      throw new NotifyError("DECRYPTION_FAILED", "invalid encapsulated key");
    }
    try {
      const rsk = await hpkeSuite.kem.deserializePrivateKey(toArrayBuffer(input.recipientPrivateKey));
      const recipient = await hpkeSuite.createRecipientContext({
        recipientKey: rsk,
        enc: toArrayBuffer(input.enc),
        info: toArrayBuffer(input.info),
      });
      const pt = await recipient.open(toArrayBuffer(input.ct), toArrayBuffer(input.aad));
      return new Uint8Array(pt);
    } catch (err) {
      throw new NotifyError("DECRYPTION_FAILED", "HPKE open failed", { cause: err });
    }
  },
};

export async function generateX25519KeyPair(): Promise<{
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}> {
  const kp = await hpkeSuite.kem.generateKeyPair();
  const [pub, priv] = await Promise.all([
    hpkeSuite.kem.serializePublicKey(kp.publicKey),
    hpkeSuite.kem.serializePrivateKey(kp.privateKey),
  ]);
  return {
    publicKey: new Uint8Array(pub),
    privateKey: new Uint8Array(priv),
  };
}
