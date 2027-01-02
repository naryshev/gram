import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { createFakeV1 } from "./fake-v1.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";
import { startupTimings, resetStartupTimingsForTests } from "../src/lib/startup-timing.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}
const accountKeys = new Map<string, string>();
const mirror = (): MirrorClient => ({
  async getAccount(accountId) {
    const keyHex = accountKeys.get(accountId);
    if (!keyHex) return null;
    return { accountId, tinybars: 110_914_457_177_500n, hbar: "11091.44571775", keyType: "ED25519", keyHex };
  },
  async getMessages() {
    return [];
  },
  async getTransaction() {
    return null;
  },
});
async function walletSession(accountId: string) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text: string) => {
      const prefix = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}
const A = "0.0.9690555";
const B = "0.0.10857167";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useSession.getState().reset();
});

async function seed() {
  const fake = createFakeV1({ enableConversationsList: true });
  const opts = { apiUrl: "https://gram.test", fetch: fake.fetch };
  const stores = sharedStores();
  const sb = await walletSession(B);
  const aStores = sharedStores();
  const a = createChatService(mirror(), null, aStores, undefined, opts);
  const b = createChatService(mirror(), null, stores, undefined, opts);
  await a.ensureReady(await walletSession(A));
  await b.ensureReady(sb);
  await b.openSelf();
  await b.sendText(B, "note1");
  await b.openPeer(A);
  await a.pollInbox();
  await b.sendText(A, "hello");
  b.disconnect();
  useSession.getState().reset();
  return { fake, opts, stores, sb, a, aStores };
}

describe("cold start", () => {
  it("records startup phases and self chat title after relaunch", async () => {
    const { opts, stores, sb } = await seed();
    resetStartupTimingsForTests();
    const reloaded = createChatService(mirror(), null, stores, undefined, opts);
    const base = composerRuntime();
    const runtime = {
      ...base,
      chat: reloaded,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => sb },
    };
    renderApp(`/chats/${B}`, runtime);
    await waitFor(() => expect(reloaded.isThreadReady?.(B)).toBe(true), { timeout: 8000 });
    const header = await screen.findByRole("banner");
    console.log("HEADER", header.textContent);
    console.log("TIMINGS", JSON.stringify(startupTimings()));
    console.log("MARKS", performance.getEntriesByType("mark").filter((m) => m.name.startsWith("gram:startup")).map((m) => `${m.name}@${m.startTime.toFixed(1)}`).join(" | "));
    const selfHistory = (await reloaded.loadThread(B)).map((m) => m.text);
    console.log("SELF", JSON.stringify(selfHistory));
    console.log("READY DM", reloaded.isThreadReady?.(A), reloaded.hasActiveDm?.(A));
  });

  it("sends optimistically while startup is held", async () => {
    const { fake, opts, stores, sb } = await seed();
    const gate = deferred();
    let held = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/auth/")) {
        held = true;
        await gate.promise;
      }
      return fake.fetch(request);
    };
    const reloaded = createChatService(mirror(), null, stores, undefined, { ...opts, fetch: fetchImpl });
    const base = composerRuntime();
    renderApp(`/chats/${B}`, {
      ...base,
      chat: reloaded,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => sb },
    });
    await waitFor(() => expect(held).toBe(true));
    const header = await screen.findByRole("banner");
    console.log("HELD HEADER", header.textContent);
    const box = document.querySelector("textarea") ?? screen.getAllByRole("textbox").at(-1)!;
    await userEvent.type(box, "Test{enter}");
    await new Promise((r) => setTimeout(r, 300));
    console.log("BODY", document.body.textContent?.slice(-500));
    gate.resolve();
    await waitFor(() => expect(screen.queryByText("Sending…")).not.toBeInTheDocument(), { timeout: 8000 });
    console.log("AFTER", document.body.textContent?.includes("Test"), document.body.textContent?.includes("still loading"));
    const notes = (await reloaded.loadThread(B)).map((m) => m.text);
    console.log("NOTES", JSON.stringify(notes));
    void within;
  });
});

class FakeSocket {
  static sockets: FakeSocket[] = [];
  readyState = 0;
  listeners: Record<string, Array<(event?: { data?: string }) => void>> = {};
  constructor() {
    FakeSocket.sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      for (const l of this.listeners.open ?? []) l();
    });
  }
  addEventListener(type: string, listener: (event?: { data?: string }) => void) {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }
  send() {}
  close() {
    this.readyState = 3;
    for (const l of this.listeners.close ?? []) l();
  }
  emit(data: string) {
    for (const l of this.listeners.message ?? []) l({ data });
  }
}

describe("realtime", () => {
  it("shows an incoming DM live after a cold start without refresh", async () => {
    const { fake, opts, stores, sb, a: sender } = await seed();
    FakeSocket.sockets = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const reloaded = createChatService(mirror(), null, stores, undefined, opts);
    const base = composerRuntime();
    renderApp(`/chats/${A}`, {
      ...base,
      chat: reloaded,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => sb },
    });
    await waitFor(() => expect(FakeSocket.sockets.length).toBeGreaterThan(0), { timeout: 8000 });
    await waitFor(() => expect(reloaded.hasActiveDm?.(A)).toBe(true), { timeout: 8000 });
    void fake;
    await sender.sendText(B, "live ping");
    const t0 = performance.now();
    for (const socket of FakeSocket.sockets) socket.emit(JSON.stringify({ type: "msg", topicId: "0.0.1000024", firstSeq: 1, lastSeq: 2, consensusTimestamp: "1.000000001", payload: "AA" }));
    await waitFor(() => expect(document.body.textContent).toContain("live ping"), { timeout: 6000 });
    console.log("LIVE", document.body.textContent?.includes("live ping"), Math.round(performance.now()-t0));
  });
});

describe("active account restore", () => {
  it("keeps the self chat titled You when WalletConnect restores the other paired account", async () => {
    const { opts, stores, sb } = await seed();
    const other = await walletSession(A);
    localStorage.setItem("gram-active-account-v1", B);
    localStorage.setItem(
      "gram-accounts-v1",
      JSON.stringify([
        { accountId: A, network: "mainnet" },
        { accountId: B, network: "mainnet" },
      ]),
    );
    const reloaded = createChatService(mirror(), null, stores, undefined, opts);
    const base = composerRuntime();
    renderApp(`/chats/${B}`, {
      ...base,
      chat: reloaded,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => other },
    });
    await waitFor(() => expect(useSession.getState().session?.accountId).toBeTruthy());
    await new Promise((r) => setTimeout(r, 400));
    const header = await screen.findByRole("banner");
    console.log("MISMATCH SESSION", useSession.getState().session?.accountId, "HEADER", header.textContent);
    const box = document.querySelector("input.composer-input");
    if (box) {
      await userEvent.click(box);
      await userEvent.type(box, "Test{enter}");
      await new Promise((r) => setTimeout(r, 800));
      console.log("MISMATCH SEND", document.body.textContent?.includes("still loading"), document.body.textContent?.includes("Test"));
    }
    expect(useSession.getState().session?.accountId).toBe(B);
    expect(header).toHaveTextContent("You");
    void sb;
  });
});

describe("delayed startup", () => {
  it("measures phases when auth is slow and readiness of the opened DM", async () => {
    const { fake, opts, stores, sb } = await seed();
    resetStartupTimingsForTests();
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.startsWith("/v1/auth/") || path.includes("/devices")) {
        await new Promise((r) => setTimeout(r, 250));
      }
      return fake.fetch(request);
    };
    FakeSocket.sockets = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    const reloaded = createChatService(mirror(), null, stores, undefined, { ...opts, fetch: fetchImpl });
    const base = composerRuntime();
    renderApp(`/chats/${A}`, {
      ...base,
      chat: reloaded,
      mirror: mirror(),
      connector: { ...base.connector, restore: async () => sb },
    });
    const t0 = performance.now();
    let readyAt: number | null = null;
    let historyAt: number | null = null;
    for (let i = 0; i < 200; i++) {
      if (historyAt === null && (useSession.getState().threads[A] ?? []).some((m) => m.text === "hello")) {
        historyAt = performance.now() - t0;
      }
      if (readyAt === null && reloaded.hasActiveDm?.(A)) readyAt = performance.now() - t0;
      if (readyAt !== null && historyAt !== null) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    await reloaded.whenReady?.();
    await new Promise((r) => setTimeout(r, 50));
    console.log("DELAYED", JSON.stringify({ historyAt, readyAt, timings: startupTimings() }));
    console.log("DELAY MARKS", performance.getEntriesByType("mark").filter((m) => m.name.startsWith("gram:startup")).slice(-20).map((m) => `${m.name}@${m.startTime.toFixed(1)}`).join(" | "));
  });
});
