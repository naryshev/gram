import { memoryKeyStore } from "@gram/crypto";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { setSplashShownForTests } from "../src/components/SplashGate.js";
import { readStoredTokens } from "../src/lib/api-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import {
  createDevice,
  devicePkB64,
  hasStoredDeviceKey,
  loadDevice,
  saveDevice,
  signDeviceAuth,
} from "../src/lib/device-keys.js";
import { indexedDbKeyStore } from "../src/lib/keystore-idb.js";
import {
  clearLiveWalletSessionsForTests,
  getAccountAuthStatus,
  isAccountMarkedNeedsResign,
  markAccountDeviceLinked,
  upsertStoredAccount,
  writeActiveAccountId,
} from "../src/lib/multi-account.js";
import { useSession } from "../src/state/session.js";
import { releaseSplash, useSplashRelease } from "../src/state/splash-release.js";
import { composerRuntime } from "./composer-runtime.js";

async function verifyEd25519(sig: Uint8Array, msg: Uint8Array, pk: Uint8Array): Promise<boolean> {
  const pubKey = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(pk),
    { name: "Ed25519" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify({ name: "Ed25519" }, pubKey, new Uint8Array(sig), new Uint8Array(msg));
}

function makeJwt(expSeconds: number, account: string): string {
  const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const payload = btoa(JSON.stringify({ exp: expSeconds, acct: account }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${header}.${payload}.sig`;
}

function mountApp(path: string, runtime: AppRuntime) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function createAuthApiFetch(options: {
  devicesByAccount: Record<
    string,
    {
      deviceId: string;
      devicePk: string;
      status: "active" | "revoked";
      tokenError?: { code: string; message: string };
    }
  >;
}) {
  const challengeCalls: Array<{ account: string; devicePk: string }> = [];
  const tokenCalls: Array<{ account: string; devicePk: string; nonce: string; sig: string }> = [];
  const nonces = new Map<string, { account: string; devicePk: string; text: string }>();

  const apiFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const pathname = new URL(url).pathname;

    if (pathname.startsWith("/v1/directory/")) {
      const account = pathname.slice("/v1/directory/".length);
      const entry = options.devicesByAccount[account];
      return Response.json({
        devices: entry
          ? [
              {
                deviceId: entry.deviceId,
                status: entry.status,
                binding: {
                  text: `gram: link device\nv: 1\nnetwork: mainnet\naccount: ${account}\ndevice: ${entry.deviceId}\ninbox-topic: 0.0.500\ndir-topic: 0.0.600\nissued-at: 2026-12-01T00:00:00Z\nexpires-at: 2027-06-01T00:00:00Z\nnonce: 00112233445566778899aabbccddeeff`,
                  sig: "sig",
                  keyType: "ed25519",
                },
                hcs: { topicId: "0.0.600", sequence: 1, consensusTimestamp: "1700000000.000000000" },
              },
            ]
          : [],
        inboxTopics: entry ? { [entry.deviceId]: "0.0.500" } : {},
      });
    }

    if (pathname === "/v1/auth/challenge") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { account: string; devicePk: string };
      challengeCalls.push(body);
      const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const text = `gram auth v1\nnonce:${nonce}\nexp:2099-01-01T00:00:00Z\nnetwork:mainnet\naccount:${body.account}\ndevice:dev`;
      nonces.set(nonce, { account: body.account, devicePk: body.devicePk, text });
      return Response.json({ nonce, text });
    }

    if (pathname === "/v1/auth/token") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        account: string;
        devicePk: string;
        nonce: string;
        sig: string;
      };
      tokenCalls.push(body);
      const entry = options.devicesByAccount[body.account];
      const ch = nonces.get(body.nonce);
      if (!ch || !entry || entry.devicePk !== body.devicePk) {
        return Response.json(
          { error: { code: "UNAUTHORIZED", message: "authentication failed" } },
          { status: 401 },
        );
      }
      const pk = decodeBase64Url(body.devicePk)!;
      const sig = decodeBase64Url(body.sig)!;
      if (!(await verifyEd25519(sig, new TextEncoder().encode(ch.text), pk))) {
        return Response.json(
          { error: { code: "UNAUTHORIZED", message: "authentication failed" } },
          { status: 401 },
        );
      }
      if (entry.status !== "active") {
        return Response.json(
          { error: { code: "DEVICE_NOT_ACTIVE", message: "device is not an active device of this account" } },
          { status: 401 },
        );
      }
      if (entry.tokenError) {
        return Response.json({ error: entry.tokenError }, { status: 401 });
      }
      const exp = Math.floor(Date.now() / 1000) + 3600;
      return Response.json({
        access: makeJwt(exp, body.account),
        refresh: makeJwt(exp + 86400, body.account),
      });
    }

    if (pathname === "/v1/devices") return Response.json([]);
    if (pathname === "/v1/conversations") return Response.json({ conversations: [] });
    if (pathname === "/v1/friend-requests") return Response.json({ incoming: [], outgoing: [] });
    if (pathname === "/v1/keypackages" || pathname === "/v1/keypackages/count") {
      return Response.json({ ok: true, count: 10 });
    }
    if (pathname === "/v1/ws/ticket") return Response.json({ ticket: "t1", expiresIn: 60 });
    return Response.json({});
  });

  return { fetch: apiFetch, challengeCalls, tokenCalls };
}

describe("persistent sign-in via device key", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    clearLiveWalletSessionsForTests();
    useSession.getState().reset();
    releaseSplash();
    setSplashShownForTests(true);
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("min-width: 768px"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
  });

  afterEach(() => {
    releaseSplash();
    vi.unstubAllGlobals();
  });

  it("stores a non-extractable WebCrypto Ed25519 CryptoKey and signs valid challenges", async () => {
    const store = memoryKeyStore();
    const device = await createDevice("0.0.1001");
    await saveDevice(store, device);
    expect(await hasStoredDeviceKey(store)).toBe(true);

    const loaded = await loadDevice(store, "0.0.1001");
    expect(loaded).not.toBeNull();
    // Node 22+ and modern browsers support WebCrypto Ed25519 non-extractable keys
    expect(loaded!.authSigningKey).toBeDefined();
    expect(loaded!.authSigningKey!.extractable).toBe(false);
    expect(loaded!.authSigningKey!.usages).toEqual(["sign"]);

    const challengeText =
      "gram auth v1\nnonce:abc123\nexp:2099-01-01T00:00:00Z\nnetwork:mainnet\naccount:0.0.1001\ndevice:" +
      loaded!.material.deviceId;
    const sig = await signDeviceAuth(loaded!, challengeText);
    const sigBytes = decodeBase64Url(sig);
    expect(sigBytes).not.toBeNull();
    expect(
      await verifyEd25519(
        sigBytes!,
        new TextEncoder().encode(challengeText),
        loaded!.material.publicPackage.leafNode.signaturePublicKey,
      ),
    ).toBe(true);

    // Lazy migration: even if device-auth-key was absent, loadDevice migrates it
    await store.del("device-auth-key");
    const migrated = await loadDevice(store, "0.0.1001");
    expect(migrated!.authSigningKey).toBeDefined();
    expect(migrated!.authSigningKey!.extractable).toBe(false);
  });

  it("silently re-authenticates on launch with empty sessionStorage, zero wallet prompts, and no tokens in localStorage", async () => {
    const account = "0.0.1001";
    const store = memoryKeyStore();
    const device = await createDevice(account);
    await saveDevice(store, device);

    const { fetch: apiFetch, challengeCalls, tokenCalls } = createAuthApiFetch({
      devicesByAccount: {
        [account]: {
          deviceId: device.material.deviceId,
          devicePk: devicePkB64(device),
          status: "active",
        },
      },
    });

    const signMessage = vi.fn(async () => ({ signatureMapB64url: "should-not-be-called" }));
    const session = createMemorySession({ accountId: account, signMessage });

    const chat = createChatService(
      { getAccount: vi.fn(), getTopicMessages: vi.fn(async () => []) } as never,
      "0.0.600",
      () => store,
      undefined,
      { apiUrl: "https://api.gram.test", fetch: apiFetch },
    );

    // Simulate app reopen: sessionStorage is empty, account is deviceLinked
    expect(readStoredTokens(account)).toBeNull();
    upsertStoredAccount({ accountId: account, network: "mainnet" });
    markAccountDeviceLinked(account, true);
    expect(getAccountAuthStatus(account)).toBe("signed-in");

    await chat.ensureReady(session, { interactiveDeviceLink: false });

    // Re-authenticated via device key with zero wallet prompts
    expect(signMessage).not.toHaveBeenCalled();
    expect(challengeCalls).toHaveLength(1);
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]?.account).toBe(account);
    expect(tokenCalls[0]?.devicePk).toBe(devicePkB64(device));

    // Tokens live in sessionStorage ONLY, never in localStorage
    expect(readStoredTokens(account)?.access).toBeTruthy();
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)!;
      const val = localStorage.getItem(key) ?? "";
      expect(val).not.toContain(readStoredTokens(account)!.access);
      expect(val).not.toContain(readStoredTokens(account)!.refresh);
    }
    expect(getAccountAuthStatus(account)).toBe("signed-in");
    expect(isAccountMarkedNeedsResign(account)).toBe(false);
    chat.disconnect();
  });

  it("falls back to Needs to sign again without prompting or looping on 30-day WALLET_REAUTH_REQUIRED", async () => {
    const account = "0.0.1002";
    const store = memoryKeyStore();
    const device = await createDevice(account);
    await saveDevice(store, device);

    const { fetch: apiFetch, tokenCalls } = createAuthApiFetch({
      devicesByAccount: {
        [account]: {
          deviceId: device.material.deviceId,
          devicePk: devicePkB64(device),
          status: "active",
          tokenError: {
            code: "WALLET_REAUTH_REQUIRED",
            message: "wallet sign-in has expired; sign in with your wallet again",
          },
        },
      },
    });

    const signMessage = vi.fn(async () => ({ signatureMapB64url: "should-not-be-called" }));
    const session = createMemorySession({ accountId: account, signMessage });

    const chat = createChatService(
      { getAccount: vi.fn(), getTopicMessages: vi.fn(async () => []) } as never,
      "0.0.600",
      () => store,
      undefined,
      { apiUrl: "https://api.gram.test", fetch: apiFetch },
    );

    upsertStoredAccount({ accountId: account, network: "mainnet" });
    markAccountDeviceLinked(account, true);

    await chat.ensureReady(session, { interactiveDeviceLink: false });

    // No wallet prompt, no retry loop, clean fallback to needs-resign
    expect(signMessage).not.toHaveBeenCalled();
    expect(tokenCalls).toHaveLength(1);
    expect(chat.deviceLinkPending?.()).toBe(true);
    expect(isAccountMarkedNeedsResign(account)).toBe(true);
    expect(getAccountAuthStatus(account)).toBe("needs-resign");
    expect(readStoredTokens(account)).toBeNull();
    chat.disconnect();
  });

  it("isolates device-key re-auth across multiple accounts on the same device", async () => {
    const acctA = "0.0.2001";
    const acctB = "0.0.2002";
    const stores = new Map<string, ReturnType<typeof memoryKeyStore>>();
    const getStore = (ns: string) => {
      let s = stores.get(ns);
      if (!s) {
        s = memoryKeyStore();
        stores.set(ns, s);
      }
      return s;
    };

    const devA = await createDevice(acctA);
    const devB = await createDevice(acctB);
    await saveDevice(getStore(`${acctA}:device`), devA);
    await saveDevice(getStore(`${acctB}:device`), devB);

    const { fetch: apiFetch, tokenCalls } = createAuthApiFetch({
      devicesByAccount: {
        [acctA]: { deviceId: devA.material.deviceId, devicePk: devicePkB64(devA), status: "active" },
        [acctB]: { deviceId: devB.material.deviceId, devicePk: devicePkB64(devB), status: "active" },
      },
    });

    const chat = createChatService(
      { getAccount: vi.fn(), getTopicMessages: vi.fn(async () => []) } as never,
      "0.0.600",
      getStore,
      undefined,
      { apiUrl: "https://api.gram.test", fetch: apiFetch },
    );

    upsertStoredAccount({ accountId: acctA, network: "mainnet" });
    upsertStoredAccount({ accountId: acctB, network: "mainnet" });
    markAccountDeviceLinked(acctA, true);
    markAccountDeviceLinked(acctB, true);

    const signA = vi.fn(async () => ({ signatureMapB64url: "nope" }));
    const signB = vi.fn(async () => ({ signatureMapB64url: "nope" }));

    await chat.ensureReady(createMemorySession({ accountId: acctA, signMessage: signA }), {
      interactiveDeviceLink: false,
    });
    await chat.ensureReady(createMemorySession({ accountId: acctB, signMessage: signB }), {
      interactiveDeviceLink: false,
    });

    expect(signA).not.toHaveBeenCalled();
    expect(signB).not.toHaveBeenCalled();
    expect(tokenCalls.map((c) => c.account)).toEqual([acctA, acctB]);
    expect(tokenCalls[0]?.devicePk).toBe(devicePkB64(devA));
    expect(tokenCalls[1]?.devicePk).toBe(devicePkB64(devB));
    expect(readStoredTokens(acctA)?.access).toBeTruthy();
    expect(readStoredTokens(acctB)?.access).toBeTruthy();
    expect(readStoredTokens(acctA)?.access).not.toBe(readStoredTokens(acctB)?.access);
    chat.disconnect();
  });

  it("respects the splash gate when restoring a device-linked account with empty sessionStorage", async () => {
    // Install a minimal in-memory IndexedDB so indexedDbKeyStore persists across calls in jsdom.
    const idbStores = new Map<string, Map<string, unknown>>([
      ["bytes", new Map()],
      ["keys", new Map()],
    ]);
    const makeReq = <T,>(run: () => T) => {
      const req: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        try {
          req.result = run();
          (req.onsuccess as ((e: Event) => void) | null)?.(new Event("success"));
        } catch (err) {
          req.error = err;
          (req.onerror as ((e: Event) => void) | null)?.(new Event("error"));
        }
      });
      return req;
    };
    const fakeDb = {
      objectStoreNames: { contains: (n: string) => idbStores.has(n) },
      createObjectStore: (n: string) => { if (!idbStores.has(n)) idbStores.set(n, new Map()); },
      close: () => {},
      transaction: (names: string | string[]) => {
        const list = Array.isArray(names) ? names : [names];
        return {
          objectStore: (n: string) => {
            const map = idbStores.get(n) ?? new Map();
            idbStores.set(n, map);
            return {
              get: (k: string) => makeReq(() => map.get(k)),
              put: (v: unknown, k: string) => makeReq(() => { map.set(k, v); return k; }),
              add: (v: unknown, k: string) => makeReq(() => { if (map.has(k)) throw new Error("exists"); map.set(k, v); return k; }),
              delete: (k: string) => makeReq(() => { map.delete(k); }),
            };
          },
          oncomplete: null,
          onerror: null,
          onabort: null,
          names: list,
        };
      },
    };
    vi.stubGlobal("indexedDB", {
      open: () => makeReq(() => fakeDb),
    });

    setSplashShownForTests(false);
    const account = "0.0.3001";
    const device = await createDevice(account);
    await saveDevice(indexedDbKeyStore(`${account}:device`), device);

    upsertStoredAccount({ accountId: account, network: "mainnet" });
    markAccountDeviceLinked(account, true);
    writeActiveAccountId(account);
    expect(readStoredTokens(account)).toBeNull();

    const runtime = composerRuntime();
    const connect = vi.fn(async () => createMemorySession({ accountId: account }));
    runtime.connector.restore = vi.fn(async () => null);
    runtime.connector.connect = connect;
    const ensureReady = vi.spyOn(runtime.chat, "ensureReady").mockResolvedValue(undefined);
    vi.spyOn(runtime.chat, "openSelf").mockResolvedValue({ topicId: "0.0.88", status: "ok" } as never);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));

    mountApp("/", runtime);
    await waitFor(() => expect(useSession.getState().session?.accountId).toBe(account));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // Nothing runs before splash release
    expect(useSplashRelease.getState().splashReleased).toBe(false);
    expect(ensureReady).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();

    // Tap to enter Gram -> ensureReady runs with interactiveDeviceLink: false
    fireEvent.click(screen.getByRole("button", { name: "Tap to enter Gram" }));
    await waitFor(() => expect(ensureReady).toHaveBeenCalledTimes(1));
    expect(ensureReady).toHaveBeenCalledWith(expect.objectContaining({ accountId: account }), {
      interactiveDeviceLink: false,
    });
    expect(connect).not.toHaveBeenCalled();
  });
});
