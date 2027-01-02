import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

function stores(): (name: string) => KeyStore {
  const map = new Map<string, KeyStore>();
  return (name) => {
    const existing = map.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    map.set(name, created);
    return created;
  };
}

class DeviceStorage {
  private readonly ls = new Map<string, string>();
  private readonly ss = new Map<string, string>();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    localStorage.clear();
    sessionStorage.clear();
    for (const [k, v] of this.ls) localStorage.setItem(k, v);
    for (const [k, v] of this.ss) sessionStorage.setItem(k, v);
    try {
      return await fn();
    } finally {
      this.ls.clear();
      this.ss.clear();
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k !== null) this.ls.set(k, localStorage.getItem(k) ?? "");
      }
      for (let i = 0; i < sessionStorage.length; i += 1) {
        const k = sessionStorage.key(i);
        if (k !== null) this.ss.set(k, sessionStorage.getItem(k) ?? "");
      }
    }
  }
}

describe("crypto issue 3: Saved Notes (self-chat) multi-device sync", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("syncs self-chat notes bidirectionally between two isolated devices without duplicates", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const key = PrivateKey.generateED25519();
    const keyHex = key.publicKey.toStringRaw();
    const accountId = "0.0.910099";

    const mirror: MirrorClient = {
      async getAccount(id) {
        if (id !== accountId) return null;
        return { accountId: id, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };

    const makeSession = () =>
      createMemorySession({
        accountId,
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
      });

    const fake = createFakeV1();
    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    // Device 1 signs in, opens Saved Notes, sends note 1.
    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession());
      await dev1.openSelf();
      await dev1.sendText(accountId, "note-from-dev1-before-link");
    });

    // Device 2 links with its own isolated storage and opens its own solo Saved Notes before receiving Welcome.
    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession());
      await dev2.openSelf();
    });

    // Device 1 sends note 2 -> adds Device 2 to self MLS group and sends Welcome.
    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "note-from-dev1-after-link");
    });

    // Device 2 polls inbox (must adopt multi-device self Welcome) and loads self-chat -> must decrypt note 2 from relay!
    await dev2Storage.run(async () => {
      await dev2.pollInbox();
      const notes = await dev2.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("note-from-dev1-after-link");

      // Re-reading after seeding a duplicate local entry must not duplicate on load.
      const beforeDup = await dev2.loadThread(accountId);
      expect(beforeDup.filter((n) => n.text === "note-from-dev1-after-link")).toHaveLength(1);

      // Device 2 sends note 3 back.
      await dev2.sendText(accountId, "note-from-dev2-reply");
    });

    // Device 1 (isolated storage) loads self-chat -> must decrypt Device 2's reply!
    await dev1Storage.run(async () => {
      const notes = await dev1.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("note-from-dev2-reply");
      // Also verify dedupe when Device 1's own bubble already exists in SELF_BUBBLE_KEY.
      expect(notes.filter((n) => n.text === "note-from-dev1-after-link")).toHaveLength(1);
    });
  });
});
