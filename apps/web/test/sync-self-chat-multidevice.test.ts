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

describe("crypto issue 3: Saved Notes (self-chat) multi-device sync", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("syncs self-chat notes bidirectionally between two devices of the same wallet without duplicates", async () => {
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

    // Device 1 signs in, opens Saved Notes, sends note 1.
    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1.ensureReady(makeSession());
    await dev1.openSelf();
    await dev1.sendText(accountId, "note-from-dev1-before-link");

    // Device 2 links with fresh localStorage (separate browser/device).
    localStorage.clear();
    sessionStorage.clear();
    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2.ensureReady(makeSession());
    // Even if Device 2 opened its own local solo Saved Notes before receiving Device 1's Welcome:
    await dev2.openSelf();

    // Device 1 sends note 2 -> syncThreadDevices adds Device 2 to self MLS group and sends Welcome.
    await dev1.sendText(accountId, "note-from-dev1-after-link");

    // Device 2 polls inbox (adopts multi-device self Welcome) and loads self-chat -> sees note 2!
    await dev2.pollInbox();
    const dev2Notes = await dev2.loadThread(accountId);
    expect(dev2Notes.map((n) => n.text)).toContain("note-from-dev1-after-link");

    // Reloading self-chat on Device 2 does not duplicate note 2.
    const dev2NotesAgain = await dev2.loadThread(accountId);
    expect(dev2NotesAgain.filter((n) => n.text === "note-from-dev1-after-link")).toHaveLength(1);

    // Device 2 sends note 3 -> Device 1 loads self-chat -> sees note 3!
    await dev2.sendText(accountId, "note-from-dev2-reply");
    const dev1Notes = await dev1.loadThread(accountId);
    expect(dev1Notes.map((n) => n.text)).toContain("note-from-dev2-reply");
  });
});
