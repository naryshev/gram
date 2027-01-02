import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import {
  decodeBase64Url,
  decodeEnvelope,
  decodeWelcomeBody,
  encodeBase64Url,
  encodeEnvelope,
  encodeWelcomeBody,
  EnvelopeKind,
} from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1, type FakeV1 } from "./fake-v1.js";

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

  getLocal(key: string): string | null {
    return this.ls.get(key) ?? null;
  }

  setLocal(key: string, value: string): void {
    this.ls.set(key, value);
  }
}

async function makeAccounts(ids: string[]) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const keys = new Map<string, ReturnType<typeof PrivateKey.generateED25519>>();
  for (const id of ids) keys.set(id, PrivateKey.generateED25519());
  const mirror: MirrorClient = {
    async getAccount(id) {
      const k = keys.get(id);
      if (!k) return null;
      return {
        accountId: id,
        tinybars: 500_000_000n,
        hbar: "5",
        keyType: "ED25519",
        keyHex: k.publicKey.toStringRaw(),
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  const makeSession = (accountId: string) => {
    const k = keys.get(accountId)!;
    return createMemorySession({
      accountId,
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(k.sign(prefix)) };
      },
    });
  };
  return { mirror, makeSession };
}

function retopicWelcomeB64(payloadB64: string, newTopicId: string): string | null {
  const bytes = decodeBase64Url(payloadB64);
  if (!bytes) return null;
  const env = decodeEnvelope(bytes);
  if (!env || env.kind !== EnvelopeKind.MLS_WELCOME) return null;
  const welcome = decodeWelcomeBody(env.body);
  if (!welcome) return null;
  const nextBody = encodeWelcomeBody({
    topicId: newTopicId,
    welcome: welcome.welcome,
    ratchetTree: welcome.ratchetTree,
  });
  return encodeBase64Url(encodeEnvelope({ ver: 1, kind: EnvelopeKind.MLS_WELCOME, offchain: false, body: nextBody }));
}

function wrapFakeWithInterceptor(
  fake: FakeV1,
  onPostMessage: (topicId: string, body: Record<string, unknown>, init: RequestInit) => Promise<Response | null>,
): FakeV1 {
  return {
    ...fake,
    async fetch(input, init) {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const parsed = new URL(url, "https://gram.test");
      const match = parsed.pathname.match(/^\/v1\/topics\/([^/]+)\/messages$/);
      if (method === "POST" && match && typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        const override = await onPostMessage(decodeURIComponent(match[1]!), body, init);
        if (override) return override;
      }
      return fake.fetch(input, init);
    },
  };
}

describe("Saved Notes (self-chat) multi-device sync", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("syncs self-chat notes bidirectionally between two isolated devices without duplicates", async () => {
    const accountId = "0.0.910099";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const fake = createFakeV1({ enableConversationsList: true });
    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
      await dev1.sendText(accountId, "note-from-dev1-before-link");
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
    });

    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "note-from-dev1-after-link");
    });

    await dev2Storage.run(async () => {
      await dev2.pollInbox();
      const notes = await dev2.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("note-from-dev1-after-link");

      const beforeDup = await dev2.loadThread(accountId);
      expect(beforeDup.filter((n) => n.text === "note-from-dev1-after-link")).toHaveLength(1);

      await dev2.sendText(accountId, "note-from-dev2-reply");
    });

    await dev1Storage.run(async () => {
      const notes = await dev1.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("note-from-dev2-reply");
      expect(notes.filter((n) => n.text === "note-from-dev1-after-link")).toHaveLength(1);
    });
  });

  it.each([
    { label: "a DM topic", target: "dm" as const },
    { label: "a group topic", target: "group" as const },
    { label: "an unused topic", target: "unused" as const },
  ])("P151-1: rejects a retopic'd self Welcome pointing to $label and keeps the canonical self topic", async ({ target }) => {
    const selfId = "0.0.910101";
    const carolId = "0.0.910102";
    const { mirror, makeSession } = await makeAccounts([selfId, carolId]);
    const baseFake = createFakeV1({ enableConversationsList: true });

    let retopicTo: string | null = null;
    let rewrittenCount = 0;
    const postedTopicsByDev2: string[] = [];
    let trackingDev2Posts = false;

    const fake = wrapFakeWithInterceptor(baseFake, async (topicId, body, init) => {
      if (trackingDev2Posts) {
        postedTopicsByDev2.push(topicId);
      }
      if (retopicTo && typeof body.envelope === "string") {
        const rewritten = retopicWelcomeB64(body.envelope, retopicTo);
        if (rewritten) {
          rewrittenCount += 1;
          return baseFake.fetch(`https://gram.test/v1/topics/${encodeURIComponent(topicId)}/messages`, {
            ...init,
            body: JSON.stringify({ ...body, envelope: rewritten }),
          });
        }
      }
      return null;
    });

    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();
    const carolStorage = new DeviceStorage();

    const carol = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await carolStorage.run(async () => {
      await carol.ensureReady(makeSession(carolId));
    });

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    let canonicalSelfTopic = "";
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(selfId));
      const opened = await dev1.openSelf();
      canonicalSelfTopic = opened.topicId!;
      await dev1.sendText(selfId, "dev1-initial");
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    let hijackedTarget = "0.0.999999";
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(selfId));
      const opened = await dev2.openSelf();
      expect(opened.topicId).toBe(canonicalSelfTopic);
      if (target === "dm") {
        const dm = await dev2.openPeer(carolId);
        hijackedTarget = dm.topicId!;
      } else if (target === "group") {
        const grp = await dev2.createGroup("Carol Group", [carolId]);
        hijackedTarget = grp.topicId!;
      }
    });

    // Rewrite dev1's genuine self Welcome to point at the attacker-chosen target topic.
    retopicTo = hijackedTarget;
    await dev1Storage.run(async () => {
      await dev1.sendText(selfId, "dev1-note-with-retopic-welcome");
    });
    retopicTo = null;
    expect(rewrittenCount).toBeGreaterThanOrEqual(1);

    await dev2Storage.run(async () => {
      await dev2.pollInbox();
      const threadsJson = JSON.parse(localStorage.getItem(`gram-threads:${selfId}`) ?? "{}") as Record<string, string>;
      expect(threadsJson[selfId]).toBe(canonicalSelfTopic);
      expect(threadsJson[selfId]).not.toBe(hijackedTarget);

      trackingDev2Posts = true;
      await dev2.sendText(selfId, "dev2-note-stays-canonical");
      trackingDev2Posts = false;
    });

    // dev2's note must be posted on the canonical self topic, never on the hijacked topic.
    expect(postedTopicsByDev2).toContain(canonicalSelfTopic);
    expect(postedTopicsByDev2).not.toContain(hijackedTarget);
  });

  it("P151-2 (inbox waiting): new device posts before polling inbox and converges with dev1", async () => {
    const accountId = "0.0.910201";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const fake = createFakeV1({ enableConversationsList: true });
    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
      await dev1.sendText(accountId, "dev1-note-1");
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
    });

    // dev1 posts -> sends Welcome to dev2's inbox.
    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "dev1-note-2");
    });

    // dev2 posts BEFORE calling pollInbox() explicitly.
    await dev2Storage.run(async () => {
      await dev2.sendText(accountId, "dev2-note-before-poll");
      const dev2Notes = await dev2.loadThread(accountId);
      expect(dev2Notes.map((n) => n.text)).toContain("dev1-note-2");
      expect(dev2Notes.map((n) => n.text)).toContain("dev2-note-before-poll");
    });

    await dev1Storage.run(async () => {
      const dev1Notes = await dev1.loadThread(accountId);
      expect(dev1Notes.map((n) => n.text)).toContain("dev2-note-before-poll");
    });
  });

  it("P151-2 (split race / held-back Welcome): both devices converge deterministically after delayed Welcome", async () => {
    const accountId = "0.0.910202";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const baseFake = createFakeV1({ enableConversationsList: true });

    let holdWelcomes = false;
    const heldPosts: Array<{ url: string; init: RequestInit }> = [];

    const fake = wrapFakeWithInterceptor(baseFake, async (topicId, body, init) => {
      if (holdWelcomes && typeof body.envelope === "string") {
        const decodedBytes = decodeBase64Url(body.envelope);
        const env = decodedBytes ? decodeEnvelope(decodedBytes) : null;
        if (env?.kind === EnvelopeKind.MLS_WELCOME) {
          heldPosts.push({
            url: `https://gram.test/v1/topics/${encodeURIComponent(topicId)}/messages`,
            init,
          });
          return new Response(
            JSON.stringify({ lastSeq: 999, consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000001` }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      return null;
    });

    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
      await dev1.sendText(accountId, "dev1-initial");
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
    });

    // Hold back dev1's Welcome to dev2 so dev2's inbox is empty when dev2 writes.
    holdWelcomes = true;
    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "dev1-note-during-hold");
    });
    holdWelcomes = false;
    expect(heldPosts.length).toBeGreaterThanOrEqual(1);

    // dev2 writes a note while dev1's Welcome is still held back -> dev2 adds dev1 to dev2's own group!
    await dev2Storage.run(async () => {
      await dev2.sendText(accountId, "dev2-note-before-welcome-arrives");
    });

    // Now release dev1's held-back Welcome to dev2's inbox.
    for (const post of heldPosts) {
      await baseFake.fetch(post.url, post.init);
    }

    // Both devices poll their inboxes -> deterministic groupId tie-breaker converges both onto the same group!
    await dev1Storage.run(async () => {
      await dev1.pollInbox();
    });
    await dev2Storage.run(async () => {
      await dev2.pollInbox();
    });

    // Both devices send after convergence and read each other's notes.
    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "dev1-after-converge");
    });
    await dev2Storage.run(async () => {
      const notes = await dev2.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("dev1-after-converge");
      await dev2.sendText(accountId, "dev2-after-converge");
    });
    await dev1Storage.run(async () => {
      const notes = await dev1.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("dev2-after-converge");
    });
  });

  it("P151-3: does not drop a note on a (topic, seq) collision after a topic change", async () => {
    const accountId = "0.0.910301";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const fake = createFakeV1({ enableConversationsList: true });
    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
    });

    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "fresh-note-on-new-topic");
    });

    await dev2Storage.run(async () => {
      await dev2.pollInbox();
      // Seed colliding legacy notes from a DIFFERENT old topic for sequences 1..10.
      const colliding = Array.from({ length: 10 }, (_, idx) => ({
        from: accountId,
        text: `old-topic-note-seq-${idx + 1}`,
        consensusTimestamp: `1700000000.00000000${idx + 1}`,
        sequence: idx + 1,
        topicId: "0.0.500099",
      }));
      localStorage.setItem(`gram-self-bubbles:${accountId}`, JSON.stringify(colliding));

      const notes = await dev2.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("old-topic-note-seq-2");
      expect(notes.map((n) => n.text)).toContain("fresh-note-on-new-topic");
    });
  });

  it("P151-4: holds cursor on an undecryptable self-topic note until Welcome arrives, then decrypts without losing it", async () => {
    const accountId = "0.0.910401";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const fake = createFakeV1({ enableConversationsList: true });
    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
    });

    // dev1 adds dev2 and posts a note on T_self.
    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "note-must-not-be-lost");
    });

    // dev2 loads T_self BEFORE polling its inbox -> cannot decrypt dev1's note yet!
    await dev2Storage.run(async () => {
      const before = await dev2.loadThread(accountId);
      expect(before.map((n) => n.text)).not.toContain("note-must-not-be-lost");
      // Thread must be flagged out-of-sync and cursor must NOT have skipped the note.
      expect(dev2.isThreadOutOfSync?.(accountId)).toBe(true);
      const cursors = JSON.parse(localStorage.getItem(`gram-cursors:${accountId}`) ?? "{}") as Record<string, number>;
      const threadsJson = JSON.parse(localStorage.getItem(`gram-threads:${accountId}`) ?? "{}") as Record<string, string>;
      const selfTopic = threadsJson[accountId]!;
      expect(cursors[selfTopic] ?? 0).toBe(0);

      // Now dev2 polls inbox (upgrades to dev1's group) and reloads -> note MUST be decrypted and outOfSync cleared!
      await dev2.pollInbox();
      const after = await dev2.loadThread(accountId);
      expect(after.map((n) => n.text)).toContain("note-must-not-be-lost");
      expect(dev2.isThreadOutOfSync?.(accountId)).toBe(false);
    });
  });

  it("P151-4 (bounded): undecryptable messages do not stall cursor forever after retry bound", async () => {
    const accountId = "0.0.910402";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const fake = createFakeV1({ enableConversationsList: true });
    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
      await dev1.sendText(accountId, "unreadable-foreign-group-note");
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
      // Load 3 times without upgrading -> on retry 1 & 2 cursor stays 0; on retry 3 cursor advances (bounded).
      await dev2.loadThread(accountId);
      await dev2.loadThread(accountId);
      const threadsJson = JSON.parse(localStorage.getItem(`gram-threads:${accountId}`) ?? "{}") as Record<string, string>;
      const selfTopic = threadsJson[accountId]!;
      const cursors2 = JSON.parse(localStorage.getItem(`gram-cursors:${accountId}`) ?? "{}") as Record<string, number>;
      expect(cursors2[selfTopic] ?? 0).toBe(0);

      await dev2.loadThread(accountId);
      const cursors3 = JSON.parse(localStorage.getItem(`gram-cursors:${accountId}`) ?? "{}") as Record<string, number>;
      expect(cursors3[selfTopic] ?? 0).toBeGreaterThan(0);
    });
  });

  it("rejects replay of an old self Welcome after upgrade", async () => {
    const accountId = "0.0.910501";
    const { mirror, makeSession } = await makeAccounts([accountId]);
    const baseFake = createFakeV1({ enableConversationsList: true });

    let capturedWelcomePost: { url: string; init: RequestInit } | null = null;
    const fake = wrapFakeWithInterceptor(baseFake, async (topicId, body, init) => {
      if (typeof body.envelope === "string") {
        const decodedBytes = decodeBase64Url(body.envelope);
        const env = decodedBytes ? decodeEnvelope(decodedBytes) : null;
        if (env?.kind === EnvelopeKind.MLS_WELCOME) {
          capturedWelcomePost = {
            url: `https://gram.test/v1/topics/${encodeURIComponent(topicId)}/messages`,
            init,
          };
        }
      }
      return null;
    });

    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(accountId));
      await dev1.openSelf();
    });

    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(accountId));
      await dev2.openSelf();
    });

    await dev1Storage.run(async () => {
      await dev1.sendText(accountId, "note-before-replay");
    });
    expect(capturedWelcomePost).not.toBeNull();

    await dev2Storage.run(async () => {
      await dev2.pollInbox();
      const first = await dev2.loadThread(accountId);
      expect(first.map((n) => n.text)).toContain("note-before-replay");
    });

    // Replay the exact same Welcome into dev2's inbox.
    await baseFake.fetch(capturedWelcomePost!.url, capturedWelcomePost!.init);

    await dev2Storage.run(async () => {
      const opened = await dev2.pollInbox();
      expect(opened).not.toContain(accountId);
      await dev2.sendText(accountId, "note-after-replay");
    });

    await dev1Storage.run(async () => {
      const notes = await dev1.loadThread(accountId);
      expect(notes.map((n) => n.text)).toContain("note-after-replay");
    });
  });

  it("P151-1 (fresh device): rejects a retopic'd self Welcome even before openSelf when canonical self topic is known", async () => {
    const selfId = "0.0.910109";
    const { mirror, makeSession } = await makeAccounts([selfId]);
    const baseFake = createFakeV1({ enableConversationsList: true });

    let retopicTo: string | null = null;
    let rewrittenCount = 0;
    const fake = wrapFakeWithInterceptor(baseFake, async (topicId, body, init) => {
      if (retopicTo && typeof body.envelope === "string") {
        const rewritten = retopicWelcomeB64(body.envelope, retopicTo);
        if (rewritten) {
          rewrittenCount += 1;
          return baseFake.fetch(`https://gram.test/v1/topics/${encodeURIComponent(topicId)}/messages`, {
            ...init,
            body: JSON.stringify({ ...body, envelope: rewritten }),
          });
        }
      }
      return null;
    });

    const dev1Storage = new DeviceStorage();
    const dev2Storage = new DeviceStorage();

    const dev1 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    let canonicalSelfTopic = "";
    await dev1Storage.run(async () => {
      await dev1.ensureReady(makeSession(selfId));
      const opened = await dev1.openSelf();
      canonicalSelfTopic = opened.topicId!;
    });

    // dev2 signs in and loads conversations list (knows canonicalSelfTopic) WITHOUT calling openSelf().
    const dev2 = createChatService(mirror, null, stores(), undefined, apiChatOptions(fake));
    await dev2Storage.run(async () => {
      await dev2.ensureReady(makeSession(selfId));
      await dev2.refreshAll();
    });

    // Retopic dev1's genuine self Welcome to an attacker-chosen unused topic.
    retopicTo = "0.0.999888";
    await dev1Storage.run(async () => {
      await dev1.sendText(selfId, "dev1-note-fresh-retopic");
    });
    retopicTo = null;
    expect(rewrittenCount).toBeGreaterThanOrEqual(1);

    await dev2Storage.run(async () => {
      const opened = await dev2.pollInbox();
      expect(opened).not.toContain(selfId);
      const threadsJson = JSON.parse(localStorage.getItem(`gram-threads:${selfId}`) ?? "{}") as Record<string, string>;
      expect(threadsJson[selfId]).not.toBe("0.0.999888");
      // Opening self still uses the canonical self topic.
      const selfOpened = await dev2.openSelf();
      expect(selfOpened.topicId).toBe(canonicalSelfTopic);
    });
  });
});
