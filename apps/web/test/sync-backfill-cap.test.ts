import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import {
  createChatService,
  MAX_BACKFILL_PASS_MS,
  MAX_INBOX_POLL_PAGES,
  MAX_TOPIC_BACKFILL_PAGES,
  MAX_TOPIC_ENVELOPE_BYTES,
  MAX_TOPIC_PAGE_MESSAGES,
} from "../src/lib/chat-service.js";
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

async function setupPair(
  bobTopicInterceptor: (
    after: number,
    realApp: { firstSeq: number; lastSeq: number; consensusTimestamp: string; payload: string },
  ) => Array<{ firstSeq: number; lastSeq: number; consensusTimestamp: string; payload: string }>,
) {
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
  let pagesFetched = 0;

  const bobFetch: typeof fetch = async (input, init) => {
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
      const pageMessages = bobTopicInterceptor(after, realApp);
      return new Response(JSON.stringify({ messages: pageMessages }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return fake.fetch(input, init);
  };

  const bob = createChatService(mirror, null, stores(), undefined, {
    ...apiChatOptions(fake),
    fetch: bobFetch,
  });
  await bob.ensureReady(makeSession("0.0.920002", bobKey));

  const opened = await alice.openPeer("0.0.920002");
  expect(opened.topicId).toBeTruthy();
  dmTopicId = opened.topicId;

  return {
    alice,
    bob,
    getPagesFetched: () => pagesFetched,
    resetPagesFetched: () => {
      pagesFetched = 0;
    },
  };
}

describe("loadThread backfill cap & page bounds", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drains a 1,050-envelope offline gap across 11 pages and decrypts the final message in one loadThread()", async () => {
    expect(MAX_TOPIC_BACKFILL_PAGES).toBeGreaterThanOrEqual(200);
    expect(MAX_INBOX_POLL_PAGES).toBeLessThan(MAX_TOPIC_BACKFILL_PAGES);
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    const GAP_FILLER = 1049;

    const { alice, bob, getPagesFetched } = await setupPair((after, realApp) => {
      const startSeq = after + 1;
      const endSeq = Math.min(GAP_FILLER + 1, after + 100);
      const out = [];
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        out.push(
          seq <= GAP_FILLER
            ? {
                firstSeq: seq,
                lastSeq: seq,
                consensusTimestamp: `1700000000.${String(seq).padStart(9, "0")}`,
                payload: filler,
              }
            : {
                firstSeq: seq,
                lastSeq: seq,
                consensusTimestamp: realApp.consensusTimestamp,
                payload: realApp.payload,
              },
        );
      }
      return out;
    });

    await alice.sendText("0.0.920002", "message-after-1049-envelopes");
    await bob.pollInbox();
    const bubbles = await bob.loadThread("0.0.920001");
    expect(getPagesFetched()).toBe(11);
    expect(bubbles.map((b) => b.text)).toContain("message-after-1049-envelopes");
  });

  it("stops immediately when a misbehaving server returns 100 messages with non-advancing sequence numbers", async () => {
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    let stallMode = false;
    const { alice, bob, getPagesFetched, resetPagesFetched } = await setupPair((after, realApp) => {
      if (!stallMode) return [realApp];
      // Return 100 messages all stuck at lastSeq === after (>= 1, non-advancing)
      return Array.from({ length: 100 }, () => ({
        firstSeq: Math.max(1, after),
        lastSeq: Math.max(1, after),
        consensusTimestamp: "1700000000.000000001",
        payload: filler,
      }));
    });

    await alice.sendText("0.0.920002", "seed-cursor");
    await bob.pollInbox();
    await bob.loadThread("0.0.920001");

    stallMode = true;
    resetPagesFetched();
    await bob.loadThread("0.0.920001");
    // Must stop after 1 page rather than looping 200 times
    expect(getPagesFetched()).toBe(1);
  });

  it("truncates oversized server pages at MAX_TOPIC_PAGE_MESSAGES (100) and rejects payloads > MAX_TOPIC_ENVELOPE_BYTES (6 KiB)", async () => {
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    const oversizedPayload = encodeBase64Url(new Uint8Array(MAX_TOPIC_ENVELOPE_BYTES + 1));

    // Case A: real message placed at index 105 (past the 100-message page cap) must NOT be processed in page 1
    let pageCalls = 0;
    const { alice, bob } = await setupPair((after, realApp) => {
      pageCalls += 1;
      if (after === 0 && pageCalls === 1) {
        const items = Array.from({ length: MAX_TOPIC_PAGE_MESSAGES }, (_, idx) => ({
          firstSeq: idx + 1,
          lastSeq: idx + 1,
          consensusTimestamp: `1700000000.${String(idx + 1).padStart(9, "0")}`,
          payload: idx === 0 ? oversizedPayload : filler,
        }));
        // Append extra items past index 99 on the same page
        items.push({
          firstSeq: MAX_TOPIC_PAGE_MESSAGES + 1,
          lastSeq: MAX_TOPIC_PAGE_MESSAGES + 1,
          consensusTimestamp: realApp.consensusTimestamp,
          payload: realApp.payload,
        });
        return items;
      }
      // Second page returns nothing so we can verify item 101 was truncated on page 1
      return [];
    });

    await alice.sendText("0.0.920002", "hidden-past-page-cap");
    await bob.pollInbox();
    const bubbles = await bob.loadThread("0.0.920001");
    expect(bubbles.map((b) => b.text)).not.toContain("hidden-past-page-cap");
    // And verify the oversized payload at seq 1 was filtered out (99 valid items < 100 -> stopped after 1 page)
    expect(pageCalls).toBe(1);
  });

  it("yields when MAX_BACKFILL_PASS_MS is exceeded and resumes cleanly from the persisted cursor on the next loadThread()", async () => {
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    const TOTAL = 250; // 3 pages: 1-100, 101-200, 201-250
    let nowMs = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);

    const { alice, bob, getPagesFetched, resetPagesFetched } = await setupPair((after, realApp) => {
      // Simulate each page taking longer than the pass budget so pass 1 yields after page 1
      nowMs += MAX_BACKFILL_PASS_MS + 1;
      const startSeq = after + 1;
      const endSeq = Math.min(TOTAL, after + 100);
      const out = [];
      for (let seq = startSeq; seq <= endSeq; seq += 1) {
        out.push(
          seq < TOTAL
            ? {
                firstSeq: seq,
                lastSeq: seq,
                consensusTimestamp: `1700000000.${String(seq).padStart(9, "0")}`,
                payload: filler,
              }
            : {
                firstSeq: seq,
                lastSeq: seq,
                consensusTimestamp: realApp.consensusTimestamp,
                payload: realApp.payload,
              },
        );
      }
      return out;
    });

    await alice.sendText("0.0.920002", "message-after-budget-resume");
    await bob.pollInbox();

    // Pass 1: fetches page 1 (seqs 1..100), exceeds MAX_BACKFILL_PASS_MS, yields & persists cursor=100
    const pass1 = await bob.loadThread("0.0.920001");
    expect(getPagesFetched()).toBe(1);
    expect(pass1.map((b) => b.text)).not.toContain("message-after-budget-resume");

    // Pass 2: resumes at cursor=100 -> page 2 (seqs 101..200), yields & persists cursor=200
    resetPagesFetched();
    const pass2 = await bob.loadThread("0.0.920001");
    expect(getPagesFetched()).toBe(1);
    expect(pass2.map((b) => b.text)).not.toContain("message-after-budget-resume");

    // Pass 3: resumes at cursor=200 -> page 3 (seqs 201..250), decrypts the message!
    resetPagesFetched();
    const pass3 = await bob.loadThread("0.0.920001");
    expect(getPagesFetched()).toBe(1);
    expect(pass3.map((b) => b.text)).toContain("message-after-budget-resume");
  });
});
