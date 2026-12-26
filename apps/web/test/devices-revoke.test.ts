import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import {
  EnvelopeKind,
  decodeEnvelope,
  decodeKeyRevokeBody,
  encodeBase64Url,
  parseRevocationText,
} from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import { wouldExceedDeviceCap } from "../src/lib/devices.js";
import type { MirrorClient } from "../src/lib/mirror.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

describe("device cap and KEY_REVOKE", () => {
  it("treats a sixth active device as over the cap", () => {
    expect(wouldExceedDeviceCap(5, false)).toBe(true);
    expect(wouldExceedDeviceCap(5, true)).toBe(false);
    expect(wouldExceedDeviceCap(4, false)).toBe(false);
  });

  it("publishes a wallet-signed KEY_REVOKE and drops the device from the active list", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey, TopicMessageSubmitTransaction, Transaction } = await import("@hiero-ledger/sdk");
    const wallet = PrivateKey.generateED25519();
    const keyHex = wallet.publicKey.toStringRaw();
    const directoryPayloads: Uint8Array[] = [];
    const topics = new Map<string, Uint8Array[]>();
    topics.set("0.0.77", directoryPayloads);
    let nextTopic = 8000;
    const entities = new Map<string, string>();
    let nextTx = 1;

    const mirror: MirrorClient = {
      async getAccount(accountId) {
        return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages(topicId, options = {}) {
        const rows = topicId === "0.0.77" ? directoryPayloads : (topics.get(topicId) ?? []);
        const after = options.afterSequence ?? 0;
        return rows.flatMap((payload, index) => {
          const sequence = index + 1;
          if (sequence <= after) return [];
          return [
            {
              topicId,
              firstSeq: sequence,
              lastSeq: sequence,
              consensusTimestamp: `${Math.floor(Date.now() / 1000)}.${String(sequence).padStart(9, "0")}`,
              payload,
            },
          ];
        });
      },
      async getTransaction(transactionId) {
        const entityId = entities.get(transactionId) ?? "0.0.88";
        return {
          transactionId,
          entityId,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
          result: "SUCCESS",
          transfers: [],
        };
      },
    };

    const session = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
      },
      executeTransaction: async (bytes) => {
        const tx = Transaction.fromBytes(new Uint8Array(bytes));
        const transactionId = `0.0.100@170000000${nextTx}.00000000${nextTx}`;
        nextTx += 1;
        if (tx instanceof TopicMessageSubmitTransaction) {
          const topicId = tx.topicId?.toString() ?? "";
          const message = tx.message;
          const payload = message instanceof Uint8Array ? message : new Uint8Array(message ?? []);
          if (topicId === "0.0.77") directoryPayloads.push(payload);
          else {
            const list = topics.get(topicId) ?? [];
            list.push(payload);
            topics.set(topicId, list);
          }
        } else {
          const topicId = `0.0.${nextTopic++}`;
          topics.set(topicId, []);
          entities.set(transactionId, topicId);
        }
        return { transactionId };
      },
    });

    const chat = createChatService(mirror, "0.0.77", sharedStores());
    await chat.ensureReady(session);
    const listed = await chat.listDevices();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.current).toBe(true);
    const deviceId = listed[0]?.deviceId;
    expect(deviceId).toMatch(/^[0-9a-f]{16}$/);
    await chat.revokeDevice(deviceId!);
    const revokePayload = directoryPayloads.find((payload) => {
      const envelope = decodeEnvelope(payload);
      return envelope?.kind === EnvelopeKind.KEY_REVOKE;
    });
    expect(revokePayload).toBeTruthy();
    const body = decodeKeyRevokeBody(decodeEnvelope(revokePayload!)!.body);
    expect(body?.by).toBe("wallet");
    expect(parseRevocationText(body!.text)?.deviceId).toBe(deviceId);
    expect(await chat.listDevices()).toHaveLength(0);
  });
});
