import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { createFakeV1 } from "./fake-v1.js";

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

async function walletSession(accountId = "0.0.100") {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const key = PrivateKey.generateED25519();
  const session = createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
    },
  });
  const mirror: MirrorClient = {
    async getAccount(id) {
      return {
        accountId: id,
        tinybars: 1n,
        hbar: "0",
        keyType: "ED25519",
        keyHex: key.publicKey.toStringRaw(),
      };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  return { session, mirror };
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("default self-chat", () => {
  it("opens Saved Notes on the connected wallet and round-trips a self-note", async () => {
    const { session, mirror } = await walletSession();
    const chat = createChatService(mirror, null, stores(), undefined, { apiUrl: null });
    await chat.ensureReady(session);
    const opened = await chat.openSelf();
    expect(opened.topicId).toBeTruthy();
    await chat.sendText("0.0.100", "note to self");
    const bubbles = await chat.loadThread("0.0.100");
    expect(bubbles.some((bubble) => bubble.text === "note to self")).toBe(true);
  });

  it("recreates MLS when a restored self thread has no group state", async () => {
    const { session, mirror } = await walletSession();
    const first = createChatService(mirror, null, stores(), undefined, { apiUrl: null });
    await first.ensureReady(session);
    await first.openSelf();

    const restored = createChatService(mirror, null, stores(), undefined, { apiUrl: null });
    await restored.ensureReady(session);
    const opened = await restored.openSelf();
    expect(opened.topicId).toBeTruthy();
    await restored.sendText("0.0.100", "yo");
    const bubbles = await restored.loadThread("0.0.100");
    expect(bubbles.some((bubble) => bubble.text === "yo")).toBe(true);
  });

  it("opens self-chat locally when remote topic creation fails", async () => {
    const { session, mirror } = await walletSession();
    const fake = createFakeV1();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input), "https://gram.test");
      if ((init?.method ?? "GET") === "POST" && url.pathname === "/v1/topics") {
        return jsonError(401, "UNAUTHORIZED", "missing access token");
      }
      return fake.fetch(input, init);
    };
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, {
      apiUrl: "https://gram.test",
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    const opened = await chat.openSelf();
    expect(opened.topicId).toBe("self:0.0.100");
    await chat.sendText("0.0.100", "yo");
    const bubbles = await chat.loadThread("0.0.100");
    expect(bubbles.some((bubble) => bubble.text === "yo")).toBe(true);
  });

  it("sends a self-note before openSelf finishes and when remote submit fails", async () => {
    const { session, mirror } = await walletSession();
    const local = createChatService(mirror, null, stores(), undefined, { apiUrl: null });
    await local.ensureReady(session);
    const opening = local.openSelf();
    await local.sendText("0.0.100", "yo");
    await opening;
    expect((await local.loadThread("0.0.100")).some((bubble) => bubble.text === "yo")).toBe(true);

    const fake = createFakeV1();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input), "https://gram.test");
      if (
        (init?.method ?? "GET") === "POST" &&
        /^\/v1\/topics\/[^/]+\/messages$/.test(url.pathname)
      ) {
        return jsonError(400, "BAD_REQUEST", "submit failed");
      }
      return fake.fetch(input, init);
    };
    const remote = createChatService(mirror, "0.0.77", stores(), undefined, {
      apiUrl: "https://gram.test",
      fetch: fetchImpl,
    });
    await remote.ensureReady(session);
    await remote.openSelf();
    await expect(remote.sendText("0.0.100", "kept locally")).resolves.toMatchObject({ from: "0.0.100", text: "kept locally" });
    expect(
      (await remote.loadThread("0.0.100")).some((bubble) => bubble.text === "kept locally"),
    ).toBe(true);
  });

  it("excludes self: placeholders from watchedTopics so only 0.0.x IDs are subscribed", async () => {
    const { session, mirror } = await walletSession();
    const fake = createFakeV1();
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input), "https://gram.test");
      if ((init?.method ?? "GET") === "POST" && url.pathname === "/v1/topics") {
        return jsonError(401, "UNAUTHORIZED", "missing access token");
      }
      return fake.fetch(input, init);
    };
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, {
      apiUrl: "https://gram.test",
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    const opened = await chat.openSelf();
    expect(opened.topicId).toBe("self:0.0.100");
    const watched = chat.watchedTopics();
    expect(watched.some((topicId) => topicId.startsWith("self:"))).toBe(false);
    expect(watched.every((topicId) => /^0\.0\.(0|[1-9][0-9]*)$/.test(topicId))).toBe(true);
    expect(watched.length).toBeGreaterThan(0);
  });

  it("upgrades a self: placeholder to a real topic when topicsCreate succeeds on retry", async () => {
    const { session, mirror } = await walletSession();
    const fake = createFakeV1();
    let topicCreates = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input), "https://gram.test");
      if ((init?.method ?? "GET") === "POST" && url.pathname === "/v1/topics") {
        topicCreates += 1;
        if (topicCreates === 1) {
          return jsonError(503, "UNAVAILABLE", "relay unavailable");
        }
      }
      return fake.fetch(input, init);
    };
    const chat = createChatService(mirror, "0.0.77", stores(), undefined, {
      apiUrl: "https://gram.test",
      fetch: fetchImpl,
    });
    await chat.ensureReady(session);
    const first = await chat.openSelf();
    expect(first.topicId).toBe("self:0.0.100");
    expect(chat.watchedTopics().some((topicId) => topicId.startsWith("self:"))).toBe(false);

    const upgraded = await chat.openSelf();
    expect(upgraded.topicId).toMatch(/^0\.0\.(0|[1-9][0-9]*)$/);
    expect(upgraded.topicId).not.toBe("self:0.0.100");
    expect(chat.watchedTopics()).toContain(upgraded.topicId);
    expect(JSON.parse(localStorage.getItem("gram-threads:0.0.100") ?? "{}")).toMatchObject({
      "0.0.100": upgraded.topicId,
    });

    await chat.sendText("0.0.100", "after upgrade");
    expect(
      (await chat.loadThread("0.0.100")).some((bubble) => bubble.text === "after upgrade"),
    ).toBe(true);
  });
});
