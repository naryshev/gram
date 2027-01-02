import { deriveDeviceId, type BindingInput } from "@gram/protocol";
import type { WalletSession } from "../src/adapters/interfaces.js";
import { signBinding } from "../src/adapters/wallet-connect.js";

const KEY_HEX = "11".repeat(32);
const DEVICE_ID = deriveDeviceId(
  Uint8Array.from(KEY_HEX.match(/../g)!.map((byte) => Number.parseInt(byte, 16))),
);

export function testBindingInput(account: string): BindingInput {
  return {
    network: "mainnet",
    account,
    deviceId: DEVICE_ID,
    deviceSigningKeyHex: KEY_HEX,
    inboxTopic: "0.0.10",
    dirTopic: "0.0.11",
    issuedAt: "2027-01-02T00:00:00Z",
    expiresAt: "2027-06-01T00:00:00Z",
    nonce: "ab".repeat(16),
  };
}

export function signTestBinding(session: WalletSession) {
  if (session.signBinding) return session.signBinding(testBindingInput(session.accountId));
  return signBinding(session.accountId, testBindingInput(session.accountId));
}
