import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, MAX_TOPIC_BACKFILL_PAGES } from "../src/lib/chat-service.js";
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

describe("loadThread backfill cap (>1,000 envelopes)", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drains a 1,050-envelope offline gap across 11 pages and decrypts the final message in one loadThread()", async () => {
    expect(MAX_TOPIC_BACKFILL_PAGES).toBeGreaterThanOrEqual(200);
    await import("../src/polyfills.js");
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    const aliceKey = PrivateKey.generateED25519();
    const bobKey = PrivateKey.generateED25519();
    const keys = new Map<string, string>([
      ["0.0.920001", aliceKey.publicKey.toStringRaw()],
      ["0.0.920002", bobKey.publicKey.toStringRaw()],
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
    await alice.ensureReady(makeSession("0.0.920001", aliceKey));

    let dmTopicId: string | null = null;
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    const GAP_FILLER = 1049;
    let pagesFetched = 0;

    const longGapBobFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (dmTopicId && parsed.pathname === `/v1/topics/${dmTopicId}/messages`) {
        pagesFetched += 1;
        const after = Number(parsed.searchParams.get("after") ?? "0");
        const realUrl = new URL(url);
        realUrl.searchParams.set("after", "0");
        const realRes = await fake.fetch(realUrl.toString(), init);
        const realBody = (await realRes.json()) as {
          messages: Array<{ firstSeq: number; lastSeq: number; consensusTimestamp: string; payload: string }>;
        };
        const realApp = realBody.messages[realBody.messages.length - 1]!;
        const startSeq = after + 1;
        const endSeq = Math.min(GAP_FILLER + 1, after + 100);
        const pageMessages = [];
        for (let seq = startSeq; seq <= endSeq; seq += 1) {
          if (seq <= GAP_FILLER) {
            pageMessages.push({
              firstSeq: seq,
              lastSeq: seq,
              consensusTimestamp: `1700000000.${String(seq).padStart(9, "0")}`,
              payload: filler,
            });
          } else {
            pageMessages.push({
              firstSeq: seq,
              lastSeq: seq,
              consensusTimestamp: realApp.consensusTimestamp,
              payload: realApp.payload,
            });
          }
        }
        return new Response(JSON.stringify({ messages: pageMessages }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return fake.fetch(input, init);
    };

    const bob = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: longGapBobFetch,
    });
    await bob.ensureReady(makeSession("0.0.920002", bobKey));

    const opened = await alice.openPeer("0.0.920002");
    expect(opened.topicId).toBeTruthy();
    dmTopicId = opened.topicId;
    await alice.sendText("0.0.920002", "message-after-1049-envelopes");

    await bob.pollInbox();
    const bubbles = await bob.loadThread("0.0.920001");
    expect(pagesFetched).toBe(11);
    expect(bubbles.map((b) => b.text)).toContain("message-after-1049-envelopes");
  });
});
