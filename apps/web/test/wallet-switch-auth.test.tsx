import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import userEvent from "@testing-library/user-event";
import { screen, waitFor, within } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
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
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
  });
}

interface Seen {
  path: string;
  method: string;
  bearer: string | null;
  bearerAccount: string | null;
}

/** Wraps the fake API to record bearer tokens and map them back to accounts. */
function recordingFetch(fake: { fetch: typeof fetch }, hooks: {
  onRequest?: (seen: Seen, request: Request) => Response | null | Promise<Response | null>;
} = {}) {
  const tokenAccount = new Map<string, string>();
  const seen: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    const header = request.headers.get("authorization");
    const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
    let bodyAccount: string | null = null;
    if (path === "/v1/auth/token") {
      const body = (await request.clone().json().catch(() => ({}))) as { account?: string };
      bodyAccount = body.account ?? null;
    }
    const entry: Seen = {
      path,
      method: request.method,
      bearer,
      bearerAccount: bearer ? (tokenAccount.get(bearer) ?? null) : null,
    };
    seen.push(entry);
    const override = hooks.onRequest ? await hooks.onRequest(entry, request) : null;
    const response = override ?? (await fake.fetch(request));
    if (path === "/v1/auth/token" && response.ok && bodyAccount) {
      const data = (await response.clone().json()) as { access: string };
      tokenAccount.set(data.access, bodyAccount);
    }
    if (path === "/v1/auth/refresh" && response.ok && bearer) {
      const data = (await response.clone().json()) as { access: string };
      const owner = tokenAccount.get(bearer);
      if (owner) tokenAccount.set(data.access, owner);
    }
    return response;
  };
  return { fetch: fetchImpl, seen, tokenAccount };
}

function unauthorized(message: string): Response {
  return new Response(JSON.stringify({ error: { code: "UNAUTHORIZED", message } }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}

describe("wallet switch auth", () => {
  it("account A logs in, logs out, account B logs in, and openPeer uses B's fresh bearer token", async () => {
    const fake = createFakeV1();
    const rec = recordingFetch(fake);
    const stores = sharedStores();
    const chat = createChatService(mirror(), "0.0.77", stores, undefined, {
      ...apiChatOptions(fake),
      fetch: rec.fetch,
    });
    const a = await walletSession("0.0.100");
    const b = await walletSession("0.0.200");
    const peer = await walletSession("0.0.300");
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));

    await chat.ensureReady(a);
    await peerChat.ensureReady(peer);
    chat.disconnect();
    await a.disconnect();

    await chat.ensureReady(b);
    const start = rec.seen.length;
    const opened = await chat.openPeer("0.0.300");
    expect(opened.topicId).toBeTruthy();
    const dmCalls = rec.seen.slice(start).filter((item) => item.path === "/v1/dms");
    expect(dmCalls.length).toBeGreaterThan(0);
    for (const call of dmCalls) {
      expect(call.bearer).toBeTruthy();
      expect(call.bearerAccount).toBe("0.0.200");
    }
  });

  it("a stale ensureReady from the logged-out account cannot wipe or replace the next account's token", async () => {
    const fake = createFakeV1();
    let release: () => void = () => undefined;
    let holdNextDevicesList = false;
    let held = false;
    const rec = recordingFetch(fake, {
      onRequest: async (entry) => {
        if (holdNextDevicesList && entry.path === "/v1/devices") {
          holdNextDevicesList = false;
          held = true;
          await new Promise<void>((resolve) => (release = resolve));
        }
        return null;
      },
    });
    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: rec.fetch,
    });
    const a = await walletSession("0.0.100");
    const b = await walletSession("0.0.200");
    const peer = await walletSession("0.0.300");
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(peer);

    await chat.ensureReady(a);
    // A restore-style ensureReady(A) is mid-flight (past auth) when the user logs out.
    holdNextDevicesList = true;
    const stale = chat.ensureReady(a);
    await vi.waitFor(() => expect(held).toBe(true));
    chat.disconnect();
    await a.disconnect();

    await chat.ensureReady(b);
    release();
    await stale;
    const opened = await chat.openPeer("0.0.300");
    expect(opened.topicId).toBeTruthy();
    const dm = rec.seen.filter((item) => item.path === "/v1/dms").at(-1);
    expect(dm?.bearer).toBeTruthy();
    expect(dm?.bearerAccount).toBe("0.0.200");
  });

  it("openPeer auto-authenticates when the bearer token is missing", async () => {
    const fake = createFakeV1();
    let failToken = false;
    const rec = recordingFetch(fake, {
      onRequest: (entry) => {
        if (failToken && entry.path === "/v1/auth/token") {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "temporary" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return null;
      },
    });
    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: rec.fetch,
    });
    const b = await walletSession("0.0.200");
    const peer = await walletSession("0.0.300");
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(peer);

    // Login whose challenge/verify fails: the UI session exists but no bearer token was stored.
    failToken = true;
    await expect(chat.ensureReady(b)).rejects.toThrow();
    failToken = false;

    const opened = await chat.openPeer("0.0.300");
    expect(opened.topicId).toBeTruthy();
    const dm = rec.seen.filter((item) => item.path === "/v1/dms").at(-1);
    expect(dm?.bearerAccount).toBe("0.0.200");
  });

  it("openPeer and createGroup re-authenticate once and retry after a 401 expired token", async () => {
    const fake = createFakeV1();
    let rejectBearers = false;
    const rec = recordingFetch(fake, {
      onRequest: (entry) => {
        if (entry.path === "/v1/auth/token") {
          // A fresh challenge/verify issues valid tokens again.
          rejectBearers = false;
          return null;
        }
        if (!rejectBearers) return null;
        if (entry.path === "/v1/auth/refresh") return unauthorized("refresh token is invalid");
        if (entry.bearer) return unauthorized("access token is invalid");
        return null;
      },
    });
    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: rec.fetch,
    });
    const b = await walletSession("0.0.200");
    const peer = await walletSession("0.0.300");
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(peer);
    await chat.ensureReady(b);
    const tokensBefore = rec.seen.filter((item) => item.path === "/v1/auth/token").length;

    rejectBearers = true;
    const opened = await chat.openPeer("0.0.300");
    expect(opened.topicId).toBeTruthy();
    expect(rec.seen.filter((item) => item.path === "/v1/auth/token").length).toBe(tokensBefore + 1);
    const dm = rec.seen.filter((item) => item.path === "/v1/dms").at(-1);
    expect(dm?.bearerAccount).toBe("0.0.200");

    rejectBearers = true;
    const group = await chat.createGroup("Switch", []);
    expect(group.id).toBeTruthy();
    expect(rec.seen.filter((item) => item.path === "/v1/auth/token").length).toBe(tokensBefore + 2);
  });

  it("surfaces a friendly error instead of raw 'missing bearer token' when re-auth keeps failing", async () => {
    const fake = createFakeV1();
    let failAuth = false;
    const rec = recordingFetch(fake, {
      onRequest: (entry) => {
        if (failAuth && (entry.path === "/v1/auth/token" || entry.path === "/v1/auth/challenge")) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "down" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        if (failAuth && entry.path === "/v1/auth/refresh") return unauthorized("refresh token is invalid");
        if (failAuth && entry.bearer) return unauthorized("missing bearer token");
        return null;
      },
    });
    const chat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, {
      ...apiChatOptions(fake),
      fetch: rec.fetch,
    });
    const b = await walletSession("0.0.200");
    const peer = await walletSession("0.0.300");
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(peer);
    await chat.ensureReady(b);
    failAuth = true;
    await expect(chat.openPeer("0.0.300")).rejects.toThrow(
      "Could not authenticate your session with Gram. Please reconnect your wallet and try again.",
    );
  });
});

describe("logout survives wallet disconnect failures", () => {
  it("ConnectPage clears chat + session even if session.disconnect throws, and a second login works", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    const first = createMemorySession({ accountId: "0.0.1234" });
    vi.spyOn(first, "disconnect").mockRejectedValue(new Error("relay down"));
    const chatDisconnect = vi.spyOn(runtime.chat, "disconnect");
    useSession.getState().setSession(first);
    renderApp("/connect", runtime);
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(chatDisconnect).toHaveBeenCalled();

    const second = createMemorySession({ accountId: "0.0.4321" });
    runtime.connector.connect = vi.fn(async () => second);
    await user.click(screen.getByRole("button", { name: "Connect wallet" }));
    await waitFor(() => expect(useSession.getState().session?.accountId).toBe("0.0.4321"));
  });

  it("Settings log out clears the session even if the wallet disconnect throws", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    const session = createMemorySession({ accountId: "0.0.1234" });
    vi.spyOn(session, "disconnect").mockRejectedValue(new Error("relay down"));
    useSession.getState().setSession(session);
    renderApp("/settings", runtime);
    await user.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(within(document.body).getByRole("button", { name: "Log in" })).toBeInTheDocument();
  });
});

describe("stale ensureReady restore loop", () => {
  it("a slow Account A ensureReady blocked in restoreThread cannot overwrite Account B's threads or groups", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    let holdRestores = false;
    let held = 0;
    const releases: Array<() => void> = [];
    const gatedStores = (name: string): KeyStore => {
      const inner = stores(name);
      if (!name.startsWith("0.0.100:") || name.endsWith(":device")) return inner;
      return {
        ...inner,
        async getKey(key: string) {
          if (holdRestores) {
            held += 1;
            await new Promise<void>((resolve) => releases.push(resolve));
          }
          return inner.getKey(key);
        },
      } as KeyStore;
    };
    const chat = createChatService(mirror(), "0.0.77", gatedStores, undefined, apiChatOptions(fake));
    const a = await walletSession("0.0.100");
    const b = await walletSession("0.0.200");
    const peer = await walletSession("0.0.300");
    const peerChat = createChatService(mirror(), "0.0.77", sharedStores(), undefined, apiChatOptions(fake));
    await peerChat.ensureReady(peer);

    // Account A has a DM with 0.0.300 and a group, both persisted.
    await chat.ensureReady(a);
    const aDm = await chat.openPeer("0.0.300");
    const aGroup = await chat.createGroup("A group", []);
    expect(aDm.topicId).toBeTruthy();

    // A restore-style ensureReady(A) blocks inside restoreThread.
    holdRestores = true;
    const stale = chat.ensureReady(a);
    await vi.waitFor(() => expect(held).toBeGreaterThan(0));
    chat.disconnect();
    await a.disconnect();

    holdRestores = false;
    await chat.ensureReady(b);
    const bDm = await chat.openPeer("0.0.300");
    const bGroup = await chat.createGroup("B group", []);
    expect(bDm.topicId).toBeTruthy();
    expect(bDm.topicId).not.toBe(aDm.topicId);

    for (const release of releases.splice(0)) release();
    await stale;

    const bAgain = await chat.openPeer("0.0.300");
    expect(bAgain.topicId).toBe(bDm.topicId);
    expect(bAgain.topicId).not.toBe(aDm.topicId);
    const groupIds = chat.listGroups().map((group) => group.id);
    expect(groupIds).toContain(bGroup.id);
    expect(groupIds).not.toContain(aGroup.id);
    expect(chat.listGroups().map((group) => group.name)).not.toContain("A group");
  });
});
