import { afterEach, describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, type ChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { upsertStoredAccount } from "../src/lib/multi-account.js";
import { useSession } from "../src/state/session.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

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
const PEER = "0.0.7000001";
const SCROLL_HEIGHT = 1400;
const CLIENT_HEIGHT = 480;

function bubbles(): string[] {
  return [...document.querySelectorAll(".log .bubble")].map((el) => el.textContent ?? "");
}

function mockLogMetrics() {
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get() {
      return (this as HTMLElement).classList?.contains("log") ? SCROLL_HEIGHT : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return (this as HTMLElement).classList?.contains("log") ? CLIENT_HEIGHT : 0;
    },
  });
}

async function seedPhone() {
  const fake = createFakeV1();
  const stores = sharedStores();
  const sa = await walletSession(A);
  const sb = await walletSession(B);
  const sp = await walletSession(PEER);
  localStorage.clear();

  const peer = createChatService(mirror(), null, sharedStores(), undefined, apiChatOptions(fake));
  services.push(peer);
  await peer.ensureReady(sp);

  const phone = createChatService(mirror(), null, stores, undefined, apiChatOptions(fake));
  services.push(phone);
  await phone.ensureReady(sa);
  await phone.openPeer(PEER);
  await peer.openPeer(A);
  await peer.sendText(A, "hello A");
  await phone.pollInbox();
  expect((await phone.loadThread(PEER)).map((m) => m.text)).toContain("hello A");

  // Add another wallet on this phone. The second wallet keeps its own MLS state and cache.
  phone.detachAccount?.();
  await phone.ensureReady(sb, { explicitDeviceLink: true });
  await phone.openPeer(PEER);
  await peer.openPeer(B);
  await peer.sendText(B, "hello B");
  await phone.pollInbox();
  expect((await phone.loadThread(PEER)).map((m) => m.text)).toContain("hello B");
  phone.detachAccount?.();

  upsertStoredAccount({ accountId: A, network: "mainnet", displayName: "main" });
  upsertStoredAccount({ accountId: B, network: "mainnet", displayName: "second" });
  mockLogMetrics();
  return { phone, sb };
}

function runtimeFor(phone: ChatService, restored: Awaited<ReturnType<typeof walletSession>>) {
  const base = composerRuntime();
  return {
    ...base,
    chat: phone,
    mirror: mirror(),
    connector: {
      ...base.connector,
      restore: async () => restored,
    },
  };
}

async function openPeerThread(user: ReturnType<typeof userEvent.setup>) {
  const link = document.querySelector('a[href="/chats/' + PEER + '"]') as HTMLElement | null;
  if (link) {
    await user.click(link);
    return;
  }
  const row = screen.queryByText(PEER);
  if (row) await user.click(row);
}

const services: ChatService[] = [];

describe("second wallet thread load", () => {
  afterEach(() => {
    cleanup();
    for (const chat of services.splice(0)) chat.disconnect();
    useSession.getState().reset();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("adds a second account, switches to it, opens a thread, and loads its messages", async () => {
    const { phone, sb } = await seedPhone();
    useSession.getState().setSession(sb);
    renderApp("/chats/" + PEER, runtimeFor(phone, sb));

    await waitFor(() => expect(useSession.getState().session?.accountId).toBe(B));
    await waitFor(() => expect(bubbles()).toContain("hello B"), { timeout: 8000 });
    expect(bubbles()).not.toContain("hello A");
  });

  it("switches back to the first account, opens a thread, and loads its messages", async () => {
    const { phone, sb } = await seedPhone();
    useSession.getState().setSession(sb);
    renderApp("/chats/" + PEER, runtimeFor(phone, sb));
    await waitFor(() => expect(bubbles()).toContain("hello B"), { timeout: 8000 });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Accounts menu/ }));
    const switcher = await screen.findByTestId("account-switcher");
    const rowA = switcher.querySelector('[data-account-id="' + A + '"]') as HTMLElement;
    expect(rowA).toBeTruthy();
    await user.click(rowA.querySelector("button") as HTMLElement);
    await waitFor(() => expect(useSession.getState().session?.accountId).toBe(A));

    await openPeerThread(user);
    await waitFor(() => expect(bubbles()).toContain("hello A"), { timeout: 8000 });
    expect(bubbles()).not.toContain("hello B");
  });

  it("scrolls the thread to the bottom on open", async () => {
    const { phone, sb } = await seedPhone();
    useSession.getState().setSession(sb);
    renderApp("/chats/" + PEER, runtimeFor(phone, sb));
    await waitFor(() => expect(bubbles()).toContain("hello B"), { timeout: 8000 });

    const log = document.querySelector(".log") as HTMLElement;
    expect(log).toBeTruthy();
    await waitFor(() => expect(log.scrollTop).toBe(SCROLL_HEIGHT));
  });
});
