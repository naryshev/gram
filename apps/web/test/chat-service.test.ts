import { describe, expect, it } from "vitest";
import { memoryKeyStore } from "@gram/crypto";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";

const mirror: MirrorClient = {
  async getAccount(accountId) {
    return {
      accountId,
      tinybars: 500_000_000n,
      hbar: "5",
      keyType: "ED25519",
      keyHex: "11".repeat(32),
    };
  },
  async getMessages() {
    return [];
  },
  async getTransaction() {
    return null;
  },
};

describe("chat service guards", () => {
  it("rejects a 0x peer before any directory lookup", async () => {
    const chat = createChatService(mirror, "0.0.77", () => memoryKeyStore());
    await expect(chat.openPeer("0x52908400098527886E0F7030069857D2E4169EE7")).rejects.toThrow(
      EVM_ACCOUNT_MESSAGE,
    );
  });

  it("refuses an HBAR send before a wallet session is ready", async () => {
    const chat = createChatService(mirror, null, () => memoryKeyStore());
    await expect(chat.sendHbar("0.0.200", 100_000_000n)).rejects.toThrow(/Connect a Hedera wallet/);
  });
});
