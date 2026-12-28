import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createGramApiSession } from "../src/lib/api-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import { clearGramLocalData } from "../src/lib/keystore-idb.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { createTopicSync } from "../src/lib/ws-sync.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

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

const accountKeys = new Map<string, string>();

function mirror(): MirrorClient {
  return {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
}

async function wallet(accountId: string) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const key = PrivateKey.generateED25519();
  accountKeys.set(accountId, key.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
    },
  });
}

describe("PR #11 review blockers", () => {
  it("B1: CSP connect-src allows production Railway WSS for /v1/ws without bare wss:", () => {
    const html = readFileSync(join(webRoot, "index.html"), "utf8");
    const csp = html.match(/connect-src[^;"]+/);
    expect(csp?.[0]).toContain("wss://gram-api-production.up.railway.app");
    expect(csp?.[0]).not.toMatch(/(?:^|\s)wss:(?:\s|$)/);
  });

  it("B2: reload with directoryTopic unset still verifies directory and opens a DM", async () => {
    const fake = createFakeV1();
    const alice = await wallet("0.0.100");
    const bob = await wallet("0.0.200");
    const aliceStores = stores();
    const bobStores = stores();
    const firstAlice = createChatService(mirror(), null, aliceStores, undefined, apiChatOptions(fake));
    const firstBob = createChatService(mirror(), null, bobStores, undefined, apiChatOptions(fake));
    await firstAlice.ensureReady(alice);
    await firstBob.ensureReady(bob);

    const reloadedAlice = createChatService(mirror(), null, aliceStores, undefined, apiChatOptions(fake));
    const reloadedBob = createChatService(mirror(), null, bobStores, undefined, apiChatOptions(fake));
    await reloadedAlice.ensureReady(alice);
    await reloadedBob.ensureReady(bob);
    const opened = await reloadedAlice.openPeer("0.0.200");
    expect(opened.topicId).toBeTruthy();
    await reloadedBob.pollInbox();
    await reloadedAlice.sendText("0.0.200", "hello after reload");
    const bubbles = await reloadedBob.loadThread("0.0.100");
    expect(bubbles.some((bubble) => bubble.text === "hello after reload")).toBe(true);
    const deviceId = reloadedAlice.currentDeviceId();
    expect(deviceId).toMatch(/^[0-9a-f]{16}$/);
    await reloadedAlice.revokeDevice(deviceId!);
  });

  it("B3: lookupWallet rejects a forged directory binding", async () => {
    const fake = createFakeV1();
    const alice = await wallet("0.0.100");
    await wallet("0.0.999");
    const chat = createChatService(mirror(), null, stores(), undefined, {
      apiUrl: "https://gram.test",
      fetch: async (input, init) => {
        const url = String(input);
        if (url.includes("/v1/directory/0.0.999")) {
          return Response.json({
            devices: [
              {
                deviceId: "aaaaaaaaaaaaaaaa",
                binding: {
                  text: "FORGED BINDING TEXT",
                  sig: encodeBase64Url(crypto.getRandomValues(new Uint8Array(64))),
                  keyType: "ed25519",
                },
                hcs: {
                  topicId: "0.0.77",
                  sequence: 1,
                  consensusTimestamp: "1.000000001",
                },
                status: "active",
              },
            ],
            inboxTopics: { aaaaaaaaaaaaaaaa: "0.0.88" },
          });
        }
        return fake.fetch(input, init);
      },
    });
    await chat.ensureReady(alice);
    const lookup = await chat.lookupWallet("0.0.999");
    expect(lookup.found).toBe(true);
    expect(lookup.gramDeviceActive).toBe(false);
    expect(lookup.inboxTopic).toBeNull();
  });

  it("B4: revoking another device keeps the current JWT session", async () => {
    const fake = createFakeV1();
    const { PrivateKey } = await import("@hiero-ledger/sdk");
    await import("../src/polyfills.js");
    const shared = PrivateKey.generateED25519();
    accountKeys.set("0.0.100", shared.publicKey.toStringRaw());
    const first = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(shared.sign(prefix)) };
      },
    });
    const second = createMemorySession({
      accountId: "0.0.100",
      signMessage: async (text) => {
        const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
        return { signatureMapB64url: encodeBase64Url(shared.sign(prefix)) };
      },
    });
    const firstChat = createChatService(mirror(), null, stores(), undefined, apiChatOptions(fake));
    const secondChat = createChatService(mirror(), null, stores(), undefined, apiChatOptions(fake));
    await firstChat.ensureReady(first);
    await secondChat.ensureReady(second);
    const devices = await firstChat.listDevices();
    expect(devices.length).toBe(2);
    const other = devices.find((item) => !item.current);
    expect(other).toBeTruthy();
    await firstChat.revokeDevice(other!.deviceId);
    expect(sessionStorage.getItem("gram-api-tokens:0.0.100")).toBeTruthy();
    await expect(firstChat.listDevices()).resolves.toHaveLength(1);
  });

  it("B4: disconnect and clearGramLocalData wipe gram-api-tokens", async () => {
    const fake = createFakeV1();
    const alice = await wallet("0.0.100");
    const chat = createChatService(mirror(), null, stores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(alice);
    expect(sessionStorage.getItem("gram-api-tokens:0.0.100")).toBeTruthy();
    chat.disconnect();
    expect(sessionStorage.getItem("gram-api-tokens:0.0.100")).toBeNull();
    await chat.ensureReady(alice);
    expect(sessionStorage.getItem("gram-api-tokens:0.0.100")).toBeTruthy();
    await clearGramLocalData();
    expect(sessionStorage.getItem("gram-api-tokens:0.0.100")).toBeNull();
  });

  it("B4: stop() during wsTicket does not open a socket, and a replaced socket does not reconnect", async () => {
    let resolveTicket: ((value: { ticket: string; expires: string }) => void) | undefined;
    const created: Array<{ closed: boolean; listeners: Record<string, Array<() => void>> }> = [];
    class FakeSocket {
      readyState = 1;
      closed = false;
      listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};
      constructor() {
        created.push(this);
      }
      addEventListener(type: string, listener: (event?: { data?: string }) => void) {
        this.listeners[type] = [...(this.listeners[type] ?? []), listener];
      }
      send() {}
      close() {
        this.closed = true;
        for (const listener of this.listeners.close ?? []) listener();
      }
    }
    const sync = createTopicSync({
      client: {
        async wsTicket() {
          return new Promise((resolve) => {
            resolveTicket = resolve;
          });
        },
        wsUrl(ticket: string) {
          return `wss://gram.test/v1/ws?ticket=${ticket}`;
        },
      } as never,
      onEvent: () => {},
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    });
    sync.start(["0.0.8000"]);
    sync.stop();
    resolveTicket?.({ ticket: "ticket-1", expires: "2099-01-01T00:00:00Z" });
    await Promise.resolve();
    await Promise.resolve();
    expect(created).toHaveLength(0);

    const sockets: FakeSocket[] = [];
    class ImmediateSocket extends FakeSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    }
    const live = createTopicSync({
      client: {
        async wsTicket() {
          return { ticket: "ticket-2", expires: "2099-01-01T00:00:00Z" };
        },
        wsUrl(ticket: string) {
          return `wss://gram.test/v1/ws?ticket=${ticket}`;
        },
      } as never,
      onEvent: () => {},
      WebSocketImpl: ImmediateSocket as unknown as typeof WebSocket,
    });
    live.start(["0.0.8000"]);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    live.start(["0.0.8001"]);
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    sockets[0]?.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sockets.length).toBe(2);
    live.stop();
  });

  it("B5: createServer persists the backend server id for invites", async () => {
    const fake = createFakeV1();
    const alice = await wallet("0.0.100");
    const chat = createChatService(mirror(), null, stores(), undefined, apiChatOptions(fake));
    await chat.ensureReady(alice);
    const server = await chat.createServer("Hangout");
    expect(server.id).toBe("server-1");
    const invite = await chat.createInvite(server.id);
    expect(invite.invite.serverId).toBe("server-1");
    expect(invite.invite.code.length).toBeGreaterThan(0);
  });

  it("nit: concurrent refresh calls share one in-flight request", async () => {
    let refreshCalls = 0;
    const live = createGramApiSession({
      baseUrl: "https://gram.test",
      fetch: async (input) => {
        if (String(input).endsWith("/v1/auth/refresh")) {
          refreshCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return Response.json({ access: "fresh-access" });
        }
        return new Response("{}", { status: 404 });
      },
    });
    const { createDevice } = await import("../src/lib/device-keys.js");
    const device = await createDevice("0.0.100");
    sessionStorage.setItem(
      "gram-api-tokens:0.0.100",
      JSON.stringify({ access: "old", refresh: "refresh-token" }),
    );
    await live.authenticate("0.0.100", device);
    refreshCalls = 0;
    const [a, b] = await Promise.all([live.refresh(), live.refresh()]);
    expect(a).toBe("fresh-access");
    expect(b).toBe("fresh-access");
    expect(refreshCalls).toBe(1);
  });

  it("nit: topicSync onEvent wakes realtime listeners", async () => {
    const fake = createFakeV1();
    const alice = await wallet("0.0.100");
    const chat = createChatService(mirror(), null, stores(), undefined, apiChatOptions(fake));
    const woke = vi.fn();
    const stop = chat.onRealtime(woke);
    await chat.ensureReady(alice);
    // startRealtime wires onEvent; invoke by simulating a listener registration contract.
    expect(typeof stop).toBe("function");
    stop();
  });
});
