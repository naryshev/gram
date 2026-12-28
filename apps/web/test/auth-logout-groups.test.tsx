import { describe, expect, it, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import userEvent from "@testing-library/user-event";
import { screen, waitFor } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { useShell } from "../src/state/shell.js";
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

async function walletSession(
  accountId: string,
  options: { signMessage?: (text: string) => Promise<{ signatureMapB64url: string }> } = {},
) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  const defaultSign = async (text: string) => {
    const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
    return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
  };
  return createMemorySession({
    accountId,
    signMessage: options.signMessage ?? defaultSign,
  });
}

describe("Bug 1: POST /v1/auth/token 401 DEVICE_NOT_ACTIVE recovery", () => {
  it("auto-links an unregistered local device key on 401 DEVICE_NOT_ACTIVE and succeeds", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const calls: { path: string; status: number }[] = [];
    let allowSign = false;

    const baseWallet = await walletSession("0.0.10857167");
    const session = createMemorySession({
      accountId: "0.0.10857167",
      signMessage: async (text) => {
        if (!allowSign) throw new Error("User dismissed HashPack during background restore");
        return baseWallet.signMessage(text);
      },
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const response = await fake.fetch(request);
      calls.push({ path, status: response.status });
      return response;
    };

    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    // Initial ensureReady fails at signMessage (simulating Safari PWA restore before device link).
    await expect(chat.ensureReady(session)).rejects.toThrow(/Sign the device link request/i);
    expect(calls.some((c) => c.path === "/v1/devices/prepare" && c.status === 200)).toBe(true);
    expect(calls.some((c) => c.path === "/v1/devices/register")).toBe(false);

    // User now approves HashPack and creates a solo group:
    // authToken returns 401 DEVICE_NOT_ACTIVE -> authenticateApi links the device once -> succeeds!
    allowSign = true;
    const created = await chat.createGroup("Solo Recovery", []);
    expect(created.name).toBe("Solo Recovery");
    expect(calls.some((c) => c.path === "/v1/auth/token" && c.status === 401)).toBe(true);
    expect(calls.some((c) => c.path === "/v1/devices/register" && c.status === 200)).toBe(true);
    expect(calls.some((c) => c.path === "/v1/auth/token" && c.status === 200)).toBe(true);
    expect(calls.some((c) => c.path === "/v1/groups" && c.status === 200)).toBe(true);
  });

  it("bounds re-link attempts (no infinite 401 loop) and pauses background pollInbox until linked", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    let token401s = 0;
    let prepares = 0;

    const session = await walletSession("0.0.10857168", {
      signMessage: async () => {
        throw new Error("HashPack rejected");
      },
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const response = await fake.fetch(request);
      if (path === "/v1/auth/token" && response.status === 401) token401s += 1;
      if (path === "/v1/devices/prepare") prepares += 1;
      return response;
    };

    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });

    await expect(chat.ensureReady(session)).rejects.toThrow(/Sign the device link request/i);
    expect(prepares).toBe(1);

    // Explicit authenticated call hits 401 DEVICE_NOT_ACTIVE -> tries bindDeviceIfNeeded ONCE -> throws actionable error.
    await expect(chat.createGroup("Blocked Group", [])).rejects.toThrow(
      /Sign the device link request/i,
    );
    expect(token401s).toBe(1);
    expect(prepares).toBe(2);

    // Background pollInbox must NOT hammer /v1/auth/token while device linking is still required.
    const opened = await chat.pollInbox();
    expect(opened).toEqual([]);
    expect(token401s).toBe(1);
  });
});

describe("Bug 2: Logout immediately clears every chat, group, request, and shell state", () => {
  it("clears chats, groups, friend requests, and shell state synchronously even while wallet disconnect hangs", async () => {
    const user = userEvent.setup();
    const session = createMemorySession({ accountId: "0.0.2001" });
    vi.spyOn(session, "disconnect").mockImplementation(() => new Promise(() => undefined));
    const runtime = composerRuntime();
    const chatDisconnect = vi.spyOn(runtime.chat, "disconnect");

    useSession.getState().setSession(session);
    useSession.getState().setThread("0.0.2002", [{ from: "0.0.2002", text: "Private DM" }]);
    useSession.getState().setGroups([
      {
        id: "grp-1",
        name: "Secret Squad",
        topicId: "0.0.9999",
        owner: "0.0.2001",
        members: ["0.0.2001"],
        kind: "group",
      },
    ]);
    useSession.getState().setFriendRequests({
      incoming: [
        {
          id: "req-1",
          fromAccount: "0.0.2003",
          toAccount: "0.0.2001",
          introMessage: "Hey there!",
          status: "pending",
          conversationId: null,
          createdAt: "2026-12-28T19:00:00.000Z",
          updatedAt: "2026-12-28T19:00:00.000Z",
        },
      ],
      outgoing: [],
      friends: [],
    });
    useShell.getState().setSearch("secret");
    useShell.getState().setInspectorOpen(true);
    useShell.getState().openProfileCard("0.0.2002");

    renderApp("/settings", runtime);

    await user.click(screen.getByRole("button", { name: "Log out" }));

    // Even though session.disconnect() NEVER resolves, every chat/group/request is cleared immediately!
    await waitFor(() => expect(useSession.getState().session).toBeNull());
    expect(chatDisconnect).toHaveBeenCalledTimes(1);
    expect(useSession.getState().threads).toEqual({});
    expect(useSession.getState().groups).toEqual([]);
    expect(useSession.getState().friendRequests.incoming).toEqual([]);
    expect(useShell.getState().search).toBe("");
    expect(useShell.getState().inspectorOpen).toBe(false);
    expect(useShell.getState().profileAccountId).toBeNull();

    // Post-logout in-flight mutators must not resurrect previous chats.
    useSession.getState().setThread("0.0.2002", [{ from: "0.0.2002", text: "Late arrival" }]);
    useSession.getState().openThread("0.0.2002");
    useSession.getState().setGroups([
      {
        id: "grp-1",
        name: "Secret Squad",
        topicId: "0.0.9999",
        owner: "0.0.2001",
        members: ["0.0.2001"],
        kind: "group",
      },
    ]);
    expect(useSession.getState().threads).toEqual({});
    expect(useSession.getState().groups).toEqual([]);
  });
});

describe("Bug 3 & refreshAll: Created groups persist across reload, logout -> re-login, and refreshAll", () => {
  it("persists solo groups, restores them after reload and logout -> re-login, and survives auth failure on reload", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const accountId = "0.0.3001";
    const session = await walletSession(accountId);

    const chat1 = createChatService(mirror(), null, stores, undefined, apiChatOptions(fake));
    const observed: string[][] = [];
    chat1.onGroups((next) => observed.push(next.map((g) => g.name)));

    await chat1.ensureReady(session);
    const created = await chat1.createGroup("Solo Founders", []);
    expect(created.name).toBe("Solo Founders");
    expect(chat1.listGroups().map((g) => g.name)).toContain("Solo Founders");
    expect(observed.at(-1)).toContain("Solo Founders");

    // Simulate logout -> memory cleared immediately
    chat1.disconnect();
    expect(chat1.listGroups()).toEqual([]);
    expect(observed.at(-1)).toEqual([]);

    // Simulate fresh page reload + re-login
    const chat2 = createChatService(mirror(), null, stores, undefined, apiChatOptions(fake));
    const observed2: string[][] = [];
    chat2.onGroups((next) => observed2.push(next.map((g) => g.name)));
    await chat2.ensureReady(session);
    expect(chat2.listGroups().map((g) => g.name)).toContain("Solo Founders");
    expect(observed2.at(-1)).toContain("Solo Founders");

    // refreshAll reloads groups + friend requests + notifies realtime listeners cleanly
    const realtimeSpy = vi.fn();
    chat2.onRealtime(realtimeSpy);
    await chat2.refreshAll();
    expect(chat2.listGroups().map((g) => g.name)).toContain("Solo Founders");
    expect(realtimeSpy).toHaveBeenCalled();

    // Simulate reload where API auth fails: saved local groups must still be hydrated and never wiped
    const failingFetch: typeof fetch = async () => new Response("server down", { status: 500 });
    const chat3 = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: failingFetch,
    });
    await expect(chat3.ensureReady(session)).rejects.toThrow();
    expect(chat3.listGroups().map((g) => g.name)).toContain("Solo Founders");
  });
});

describe("PR #38 review B3: late createGroup must not cross accounts", () => {
  function storedGroups(accountId: string): string[] {
    const raw = localStorage.getItem(`gram-groups:${accountId}`);
    return raw ? (JSON.parse(raw) as { name: string }[]).map((g) => g.name) : [];
  }

  it("a slow Account A createGroup finishing after switch to Account B leaves B's groups and storage untouched", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const a = await walletSession("0.0.6001");
    const b = await walletSession("0.0.6002");
    let release: (() => void) | null = null;
    let hold = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (hold && request.method === "POST" && path === "/v1/groups") {
        hold = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    const emitted: string[][] = [];
    chat.onGroups((next) => emitted.push(next.map((g) => g.name)));

    await chat.ensureReady(a);
    await chat.createGroup("A First", []);
    expect(storedGroups("0.0.6001")).toEqual(["A First"]);

    hold = true;
    const late = chat.createGroup("A Late", []);
    await vi.waitFor(() => expect(release).not.toBeNull());

    // Direct switch to B while A's create is held.
    await chat.ensureReady(b);
    await chat.createGroup("B Group", []);
    expect(chat.listGroups().map((g) => g.name)).toEqual(["B Group"]);

    release!();
    await late.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    expect(chat.listGroups().map((g) => g.name)).toEqual(["B Group"]);
    expect(storedGroups("0.0.6002")).toEqual(["B Group"]);
    expect(storedGroups("0.0.6001")).not.toContain("B Group");
    expect(storedGroups("0.0.6001")).toContain("A First");
    for (const snapshot of emitted.slice(emitted.findIndex((s) => s.includes("B Group")))) {
      expect(snapshot).not.toContain("A Late");
      expect(snapshot).not.toContain("A First");
    }
  });

  it("a slow Account A createGroup finishing after logout does not repopulate groups or emit them", async () => {
    const fake = createFakeV1();
    const stores = sharedStores();
    const a = await walletSession("0.0.6101");
    let release: (() => void) | null = null;
    let hold = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (hold && request.method === "POST" && path === "/v1/groups") {
        hold = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return fake.fetch(request);
    };
    const chat = createChatService(mirror(), null, stores, undefined, {
      ...apiChatOptions(fake),
      fetch: fetchImpl,
    });
    await chat.ensureReady(a);
    hold = true;
    const late = chat.createGroup("A Late", []);
    await vi.waitFor(() => expect(release).not.toBeNull());

    chat.disconnect();
    const emitted: string[][] = [];
    chat.onGroups((next) => emitted.push(next.map((g) => g.name)));
    release!();
    await late.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));

    expect(chat.listGroups()).toEqual([]);
    for (const snapshot of emitted) expect(snapshot).toEqual([]);
  });
});
