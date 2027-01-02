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

describe("crypto issue 8: inbox Welcome transient retry & pagination", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds inbox cursor on transient 503 during per-Welcome directory sync and joins on the next poll", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = new Map<string, string>([
      ["0.0.910201", aliceKey.publicKey.toStringRaw()],
      ["0.0.910202", bobKey.publicKey.toStringRaw()],
    ]);

    const mirror: MirrorClient = {
      async getAccount(id) {
        const keyHex = keys.get(id);
        if (!keyHex) return null;
        return { accountId: id, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };

    const makeSession = (accountId: string, key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
      });

    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910201", aliceKey));

    // Inject a 503 ONLY on the batch directory call (GET /v1/directory?accounts=...) made INSIDE Bob's Welcome loop.
    let failWelcomeDir = false;
    let injectedFailures = 0;
    const flakyBobFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (failWelcomeDir && parsed.pathname === "/v1/directory") {
        injectedFailures += 1;
        return new Response(JSON.stringify({ code: "INTERNAL", message: "transient 503" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return fake.fetch(input, init);
    };

    const bob = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: flakyBobFetch,
    });
    await bob.ensureReady(makeSession("0.0.910202", bobKey));

    // Alice opens DM with Bob (posts Welcome to Bob's inbox) and sends a message.
    await alice.openPeer("0.0.910202");
    await alice.sendText("0.0.910202", "hello after transient 503");

    // First poll on Bob hits 503 inside the Welcome loop -> must NOT advance cursor past the Welcome!
    failWelcomeDir = true;
    const firstOpened = await bob.pollInbox();
    expect(injectedFailures).toBeGreaterThanOrEqual(1);
    expect(firstOpened).toEqual([]);

    // Next poll succeeds once 503 clears -> Bob joins DM and decrypts Alice's message!
    failWelcomeDir = false;
    const secondOpened = await bob.pollInbox();
    expect(secondOpened).toContain("0.0.910201");
    const bubbles = await bob.loadThread("0.0.910201");
    expect(bubbles.map((b) => b.text)).toContain("hello after transient 503");
  });

  it("paginates inbox past 100 messages so a Welcome on page 2 is joined in one pollInbox()", async () => {
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = new Map<string, string>([
      ["0.0.910301", aliceKey.publicKey.toStringRaw()],
      ["0.0.910302", bobKey.publicKey.toStringRaw()],
    ]);

    const mirror: MirrorClient = {
      async getAccount(id) {
        const keyHex = keys.get(id);
        if (!keyHex) return null;
        return { accountId: id, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    };

    const makeSession = (accountId: string, key: typeof aliceKey) =>
      createMemorySession({
        accountId,
        signMessage: async (text) => {
          const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
          return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
        },
      });

    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910301", aliceKey));

    let bobInboxTopic: string | null = null;
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    const paginatedBobFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (bobInboxTopic && parsed.pathname === `/v1/topics/${bobInboxTopic}/messages`) {
        const after = Number(parsed.searchParams.get("after") ?? "0");
        if (after === 0) {
          // Page 1: 100 filler non-Welcome envelopes (seq 1..100)
          const page1 = Array.from({ length: 100 }, (_, i) => ({
            firstSeq: i + 1,
            lastSeq: i + 1,
            consensusTimestamp: `1700000000.${String(i + 1).padStart(9, "0")}`,
            payload: filler,
          }));
          return new Response(JSON.stringify({ messages: page1 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (after === 100) {
          // Page 2: delegate to fake's actual inbox (after=0) and shift sequences to 101+
          const realUrl = new URL(url);
          realUrl.searchParams.set("after", "0");
          const realRes = await fake.fetch(realUrl.toString(), init);
          const body = (await realRes.json()) as {
            messages: Array<{ firstSeq: number; lastSeq: number; consensusTimestamp: string; payload: string }>;
          };
          const shifted = body.messages.map((m) => ({
            ...m,
            firstSeq: m.firstSeq + 100,
            lastSeq: m.lastSeq + 100,
          }));
          return new Response(JSON.stringify({ messages: shifted }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
      }
      return fake.fetch(input, init);
    };

    const bob = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: paginatedBobFetch,
    });
    await bob.ensureReady(makeSession("0.0.910302", bobKey));
    bobInboxTopic = localStorage.getItem("gram-inbox:0.0.910302");
    expect(bobInboxTopic).toBeTruthy();

    await alice.openPeer("0.0.910302");
    await alice.sendText("0.0.910302", "welcome on page 2");

    // A SINGLE pollInbox() must paginate past the 100 filler messages and join the Welcome on page 2!
    const opened = await bob.pollInbox();
    expect(opened).toContain("0.0.910301");
    const bubbles = await bob.loadThread("0.0.910301");
    expect(bubbles.map((b) => b.text)).toContain("welcome on page 2");
  });
});
