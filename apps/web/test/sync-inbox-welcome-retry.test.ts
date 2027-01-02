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

async function setupHarness(accounts: string[]) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const keys = new Map<string, ReturnType<typeof PrivateKey.generateED25519>>();
  const pubHex = new Map<string, string>();
  for (const id of accounts) {
    const k = PrivateKey.generateED25519();
    keys.set(id, k);
    pubHex.set(id, k.publicKey.toStringRaw());
  }
  const mirror: MirrorClient = {
    async getAccount(id) {
      const keyHex = pubHex.get(id);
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
  const makeSession = (accountId: string) => {
    const key = keys.get(accountId)!;
    return createMemorySession({
      accountId,
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
    });
  };
  return { mirror, makeSession };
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
    const { mirror, makeSession } = await setupHarness(["0.0.910201", "0.0.910202"]);
    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910201"));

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
    await bob.ensureReady(makeSession("0.0.910202"));

    await alice.openPeer("0.0.910202");
    await alice.sendText("0.0.910202", "hello after transient 503");

    failWelcomeDir = true;
    const firstOpened = await bob.pollInbox();
    expect(injectedFailures).toBeGreaterThanOrEqual(1);
    expect(firstOpened).toEqual([]);

    failWelcomeDir = false;
    const secondOpened = await bob.pollInbox();
    expect(secondOpened).toContain("0.0.910201");
    const bubbles = await bob.loadThread("0.0.910201");
    expect(bubbles.map((b) => b.text)).toContain("hello after transient 503");
  });

  it("paginates inbox past 100 messages so a Welcome on page 2 is joined in one pollInbox()", async () => {
    const { mirror, makeSession } = await setupHarness(["0.0.910301", "0.0.910302"]);
    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910301"));

    let bobInboxTopic: string | null = null;
    const filler = encodeBase64Url(new Uint8Array([0, 1, 2, 3]));
    const paginatedBobFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (bobInboxTopic && parsed.pathname === `/v1/topics/${bobInboxTopic}/messages`) {
        const after = Number(parsed.searchParams.get("after") ?? "0");
        if (after === 0) {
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
    await bob.ensureReady(makeSession("0.0.910302"));
    bobInboxTopic = localStorage.getItem("gram-inbox:0.0.910302");
    expect(bobInboxTopic).toBeTruthy();

    await alice.openPeer("0.0.910302");
    await alice.sendText("0.0.910302", "welcome on page 2");

    const opened = await bob.pollInbox();
    expect(opened).toContain("0.0.910301");
    const bubbles = await bob.loadThread("0.0.910301");
    expect(bubbles.map((b) => b.text)).toContain("welcome on page 2");
  });

  it("F1: advances inbox cursor on intentional skips (DM hijack / active leaf) so later invites are never stalled", async () => {
    const { mirror, makeSession } = await setupHarness(["0.0.910401", "0.0.910402", "0.0.910403"]);
    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    const bob = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    const carol = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));

    await alice.ensureReady(makeSession("0.0.910401"));
    await bob.ensureReady(makeSession("0.0.910402"));
    await carol.ensureReady(makeSession("0.0.910403"));

    // 1. Alice and Bob establish a legitimate DM on topic T1.
    await alice.openPeer("0.0.910402");
    await bob.pollInbox();
    const bobInbox = localStorage.getItem("gram-inbox:0.0.910402")!;
    expect(bobInbox).toBeTruthy();

    // 2. A second Alice device (or crafted client) sends a fresh DM Welcome for Alice->Bob on a DIFFERENT topic T2.
    // This triggers the DM hijack guard (prev.topicId !== topicId) and must be intentionally skipped AND advance the cursor!
    const aliceRogue = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await aliceRogue.ensureReady(makeSession("0.0.910401"));
    await aliceRogue.openPeer("0.0.910402");

    // First poll processes only the crafted hijack Welcome — must advance cursor past it!
    const skippedOpened = await bob.pollInbox();
    expect(skippedOpened).toEqual([]);
    const cursorsAfterSkip = JSON.parse(localStorage.getItem("gram-cursors:0.0.910402") ?? "{}") as Record<string, number>;
    const cursorAfterHijack = cursorsAfterSkip[bobInbox] ?? 0;
    expect(cursorAfterHijack).toBeGreaterThan(1);

    // 3. Carol sends a legitimate invite to Bob AFTER the crafted Welcome.
    await carol.openPeer("0.0.910402");
    await carol.sendText("0.0.910402", "hello from carol after skipped hijack");

    // Bob's next poll must join Carol cleanly instead of stalling on the earlier skipped Welcome!
    const carolOpened = await bob.pollInbox();
    expect(carolOpened).toContain("0.0.910403");
    const carolBubbles = await bob.loadThread("0.0.910403");
    expect(carolBubbles.map((b) => b.text)).toContain("hello from carol after skipped hijack");
  });

  it("F2: surfaces a user-visible notice on persistent transient failures and bounds retries", async () => {
    const { mirror, makeSession } = await setupHarness(["0.0.910501", "0.0.910502", "0.0.910503"]);
    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    const carol = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910501"));
    await carol.ensureReady(makeSession("0.0.910503"));

    let failWelcomeDir = false;
    let inWelcomeLoop = false;
    let bobInboxTopicForF2: string | null = null;
    const flakyBobFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (bobInboxTopicForF2 && parsed.pathname === `/v1/topics/${bobInboxTopicForF2}/messages`) {
        inWelcomeLoop = true;
      }
      if (failWelcomeDir && inWelcomeLoop && parsed.pathname === "/v1/directory") {
        inWelcomeLoop = false;
        return new Response(JSON.stringify({ code: "INTERNAL", message: "persistent 503" }), {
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
    await bob.ensureReady(makeSession("0.0.910502"));
    const bobInbox = localStorage.getItem("gram-inbox:0.0.910502")!;
    bobInboxTopicForF2 = bobInbox;

    await alice.openPeer("0.0.910502");
    failWelcomeDir = true;

    // Polls 1-2: held silently, no notice yet
    await bob.pollInbox();
    await bob.pollInbox();
    expect(bob.relayNotice()).toBeNull();

    // Poll 3: user-visible delay notice appears while still holding cursor
    await bob.pollInbox();
    expect(bob.relayNotice()).toMatch(/temporarily delayed/i);
    const cursorsMid = JSON.parse(localStorage.getItem("gram-cursors:0.0.910502") ?? "{}") as Record<string, number>;
    expect(cursorsMid[bobInbox] ?? 0).toBe(0);

    // Polls 4..10: bounded at 10 attempts, then advances cursor and surfaces exhausted notice
    for (let i = 4; i <= 10; i++) {
      await bob.pollInbox();
    }
    expect(bob.relayNotice()).toMatch(/could not be opened after repeated retries/i);
    const cursorsAfterBound = JSON.parse(localStorage.getItem("gram-cursors:0.0.910502") ?? "{}") as Record<string, number>;
    expect(cursorsAfterBound[bobInbox] ?? 0).toBeGreaterThanOrEqual(1);

    // Once 503 clears, a later invite from Carol is processed normally.
    failWelcomeDir = false;
    await carol.openPeer("0.0.910502");
    await carol.sendText("0.0.910502", "carol after bounded failure");
    const opened = await bob.pollInbox();
    expect(opened).toContain("0.0.910503");
  });

  it("F3: refreshes token and retries on 401 during Welcome directory sync instead of permanently skipping", async () => {
    const { mirror, makeSession } = await setupHarness(["0.0.910601", "0.0.910602"]);
    const fake = createFakeV1();
    const alice = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await alice.ensureReady(makeSession("0.0.910601"));

    let failOnceWith401 = false;
    let refreshCalls = 0;
    const authFlakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === "/v1/auth/refresh") {
        refreshCalls += 1;
      }
      if (failOnceWith401 && parsed.pathname === "/v1/directory") {
        failOnceWith401 = false;
        return new Response(JSON.stringify({ code: "UNAUTHORIZED", message: "token expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return fake.fetch(input, init);
    };

    const bob = createChatService(mirror, null, stores(), undefined, {
      ...apiChatOptions(fake),
      fetch: authFlakyFetch,
    });
    await bob.ensureReady(makeSession("0.0.910602"));

    await alice.openPeer("0.0.910602");
    await alice.sendText("0.0.910602", "hello after 401 refresh");

    failOnceWith401 = true;
    const opened = await bob.pollInbox();
    expect(refreshCalls).toBeGreaterThanOrEqual(1);
    expect(opened).toContain("0.0.910601");
    const bubbles = await bob.loadThread("0.0.910601");
    expect(bubbles.map((b) => b.text)).toContain("hello after 401 refresh");
  });
});
