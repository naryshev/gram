import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { createChatService, type ChatService } from "../src/lib/chat-service.js";
import { DeviceLoadError } from "../src/lib/device-keys.js";
import { setDeviceLoadFailed, setUnverifiedDeviceRevocation } from "../src/lib/device-load-status.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { createFakeV1 } from "./fake-v1.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";
import {
  disablePush,
  enablePushFromTap,
  forgetAccountPush,
  PUSH_ENABLED_KEY,
  PUSH_STATE_KEY,
  pushEnvironment,
  registeredPushAccounts,
  releaseAccountPush,
  resetPushCapabilityForTests,
  setPushBridge,
  syncPushRegistrations,
  webPushCapability,
} from "../src/lib/web-push.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const swSource = readFileSync(join(rootDir, "public/sw.js"), "utf8");
const vercel = JSON.parse(readFileSync(join(rootDir, "../vercel.json"), "utf8")) as {
  rewrites: Array<{ source: string; destination: string; has?: Array<{ value: string }> }>;
};

interface Shown {
  title: string;
  options: Record<string, unknown> | undefined;
}

type FakeClient = Record<string, unknown> & { url: string; focus?: ReturnType<typeof vi.fn> };

function loadServiceWorker(clients: FakeClient[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const posted: Array<{ url: string; data: unknown }> = [];
  const self = {
    location: new URL("https://app.usegram.app/sw.js"),
    clients: {
      matchAll: vi.fn(async () => clients),
      openWindow: vi.fn(async (url: string) => {
        opened.push(url);
        return null;
      }),
      claim: vi.fn(async () => undefined),
    },
    registration: {
      showNotification: vi.fn(async (title: string, options?: Record<string, unknown>) => {
        shown.push({ title, options });
      }),
    },
    skipWaiting: vi.fn(async () => undefined),
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.set(type, listener);
    },
    caches: {
      open: vi.fn(() => {
        throw new Error("unexpected cache");
      }),
    },
  };
  for (const client of clients) {
    client.postMessage = (data: unknown) => posted.push({ url: String(client.url), data });
    client.focus = vi.fn(async () => client);
  }
  vm.runInNewContext(swSource, { self, URL, console });
  async function dispatch(type: string, event: Record<string, unknown>) {
    const pending: Promise<unknown>[] = [];
    listeners.get(type)?.({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.all(pending);
  }
  return { listeners, shown, opened, posted, self, dispatch };
}

function pushEvent(text: string | null) {
  return { data: text === null ? null : { text: () => text } };
}


const A = "0.0.100" as const;
const services: ChatService[] = [];

async function fixture() {
  await import("../src/polyfills.js");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const key = PrivateKey.generateED25519();
  const fake = createFakeV1();
  const stores = new Map<string, KeyStore>();
  const store = (name: string) => {
    let value = stores.get(name);
    if (!value) {
      value = memoryKeyStore();
      stores.set(name, value);
    }
    return value;
  };
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      return accountId === A
        ? { accountId, tinybars: 0n, hbar: "0", keyType: "ED25519", keyHex: key.publicKey.toStringRaw() }
        : null;
    },
    async getMessages() { return []; },
    async getTransaction() { return null; },
  };
  const wallet = () =>
    createMemorySession({
      accountId: A,
      signMessage: async (text: string) => {
        const prefix = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
        const { encodeBase64Url } = await import("@gram/protocol");
        return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
      },
    });
  const service = () => {
    const chat = createChatService(mirror, "0.0.77", store, undefined, {
      apiUrl: "https://gram.test",
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.pathname === "/v1/devices/replace-candidate") {
          const account = url.searchParams.get("account")!;
          const dir = (await (await fake.fetch("https://gram.test/v1/directory/" + account)).json()) as {
            devices: Array<{ deviceId: string; status: string; binding: { text: string } }>;
          };
          const old = dir.devices.find((row) => row.status === "active");
          if (!old) return new Response(JSON.stringify({ deviceId: null }), { status: 200 });
          const { parseBindingText } = await import("@gram/protocol");
          return new Response(
            JSON.stringify({
              deviceId: old.deviceId,
              deviceSigningKeyHex: parseBindingText(old.binding.text)!.deviceSigningKeyHex,
            }),
            { status: 200 },
          );
        }
        return fake.fetch(request);
      }) as typeof fetch,
    });
    services.push(chat);
    return chat;
  };
  const deviceStore = () => store(A + ":device");
  return { service, wallet, deviceStore };
}

async function corruptStart(f: Awaited<ReturnType<typeof fixture>>) {
  const first = f.service();
  await first.ensureReady(f.wallet());
  first.disconnect();
  await f.deviceStore().put("device-secret", new Uint8Array([1, 2, 3, 4]));
  const chat = f.service();
  await expect(chat.ensureReady(f.wallet())).rejects.toBeInstanceOf(DeviceLoadError);
  return { chat };
}

async function settlePushQueue() {
  await releaseAccountPush("0.0.999");
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  for (const service of services.splice(0)) service.disconnect();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  setDeviceLoadFailed(A, false);
  setUnverifiedDeviceRevocation(A, null);
  resetPushCapabilityForTests();
  setPushBridge(null);
  useSession.getState().reset();
});

describe("push service worker", () => {
  it("shows the generic notification and wakes app windows for the exact wake payload", async () => {
    const app: FakeClient = { url: "https://app.usegram.app/chats" };
    const sw = loadServiceWorker([app]);
    await sw.dispatch("push", pushEvent('{"v":1,"type":"wake"}'));
    expect(sw.shown).toEqual([
      { title: "New message in Gram", options: expect.objectContaining({ tag: "gram-wake" }) },
    ]);
    expect(sw.posted).toEqual([{ url: app.url, data: { type: "gram-push-wake" } }]);
  });

  const rejected = [
    '{"v":1,"type":"wake","sender":"0.0.1234"}',
    '{"v":1,"type":"wake","text":"meet me at 5"}',
    '{"v":1,"type":"wake","app":"Hashpop"}',
    '{"type":"wake"}',
    '{"v":1}',
    '{"v":"1","type":"wake"}',
    '{"v":2,"type":"wake"}',
    '{"v":1,"type":"message"}',
    '{"v":1,"type":"WAKE"}',
    '[{"v":1,"type":"wake"}]',
    '"wake"',
    "null",
    "not json",
    "",
    '{"t":"n"}',
  ];

  it.each(rejected)("rejects %s without waking the app and never shows its content", async (payload) => {
    const app: FakeClient = { url: "https://app.usegram.app/chats" };
    const sw = loadServiceWorker([app]);
    await sw.dispatch("push", pushEvent(payload));
    expect(sw.posted).toEqual([]);
    expect(sw.shown).toHaveLength(1);
    expect(sw.shown[0]!.title).toBe("New message in Gram");
    const rendered = JSON.stringify(sw.shown[0]);
    for (const leak of ["0.0.1234", "meet me", "Hashpop", "sender", "message\""]) {
      if (payload.includes(leak)) expect(rendered).not.toContain(leak);
    }
    expect(sw.shown[0]!.options?.body).toBeUndefined();
  });

  it("shows the generic notification for a push without data", async () => {
    const sw = loadServiceWorker([]);
    await sw.dispatch("push", pushEvent(null));
    expect(sw.shown.map((item) => item.title)).toEqual(["New message in Gram"]);
    expect(sw.posted).toEqual([]);
  });

  it("never registers a fetch handler or touches Cache Storage (CL-10)", async () => {
    const sw = loadServiceWorker([]);
    expect([...sw.listeners.keys()].sort()).toEqual(["install", "notificationclick", "push"]);
    expect(swSource).not.toMatch(/caches\s*\.|CacheStorage|respondWith|importScripts/);
    await sw.dispatch("install", {});
    await sw.dispatch("push", pushEvent('{"v":1,"type":"wake"}'));
    expect(sw.self.caches.open).not.toHaveBeenCalled();
  });

  it("does not claim clients, so open /embed frames are not taken over", async () => {
    const sw = loadServiceWorker([]);
    await sw.dispatch("install", {});
    expect(sw.self.clients.claim).not.toHaveBeenCalled();
    expect(swSource).not.toContain("clients.claim");
  });

  it("never messages or focuses /embed* clients", async () => {
    const embed: FakeClient = { url: "https://app.usegram.app/embed/chat?app=x", focused: true, visibilityState: "visible" };
    const embedRoot: FakeClient = { url: "https://app.usegram.app/embed", focused: false, visibilityState: "visible" };
    const sw = loadServiceWorker([embed, embedRoot]);
    await sw.dispatch("push", pushEvent('{"v":1,"type":"wake"}'));
    expect(sw.posted).toEqual([]);
    const close = vi.fn();
    await sw.dispatch("notificationclick", { notification: { close } });
    expect(close).toHaveBeenCalled();
    expect(embed.focus).not.toHaveBeenCalled();
    expect(embedRoot.focus).not.toHaveBeenCalled();
    expect(sw.opened).toEqual(["https://app.usegram.app/"]);
  });

  it("focuses an existing app window on click", async () => {
    const embed: FakeClient = { url: "https://app.usegram.app/embed/chat", focused: false };
    const app: FakeClient = { url: "https://app.usegram.app/settings", focused: false, visibilityState: "visible" };
    const sw = loadServiceWorker([embed, app]);
    await sw.dispatch("notificationclick", { notification: { close: vi.fn() } });
    expect(app.focus).toHaveBeenCalledTimes(1);
    expect(embed.focus).not.toHaveBeenCalled();
    expect(sw.opened).toEqual([]);
  });

  it("opens the app root on click when no window is open, ignoring notification data", async () => {
    const sw = loadServiceWorker([]);
    await sw.dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { url: "https://evil.example/" } },
    });
    expect(sw.opened).toEqual(["https://app.usegram.app/"]);
  });

  it("registers /sw.js at scope / when no registration exists", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    (navigator.serviceWorker.getRegistration as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    await enablePushFromTap();
    expect(env.register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
  });

  it("is served as a script on the app hosts instead of the SPA fallback", () => {
    const rules = vercel.rewrites.filter((rule) => rule.destination === "/web/dist/:file");
    expect(rules.length).toBeGreaterThanOrEqual(2);
    for (const rule of rules) {
      const match = /^\/:file\((.*)\)$/.exec(rule.source);
      expect(match).not.toBeNull();
      const re = new RegExp("^(" + match![1] + ")$");
      expect(re.test("sw.js")).toBe(true);
      expect(re.test("embed")).toBe(false);
    }
  });
});

const VAPID = (() => {
  const bytes = new Uint8Array(65);
  bytes[0] = 4;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
})();

interface Call {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

function stubPushEnvironment(options: { permission?: NotificationPermission; webPush?: boolean } = {}) {
  const calls: Call[] = [];
  let permission: NotificationPermission = options.permission ?? "default";
  const requestPermission = vi.fn(async () => {
    permission = "granted";
    return permission;
  });
  vi.stubGlobal("Notification", {
    get permission() {
      return permission;
    },
    requestPermission,
  });
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    options: { applicationServerKey: null },
    toJSON: () => ({
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      expirationTime: null,
      keys: { p256dh: "B".repeat(87), auth: "C".repeat(22) },
    }),
    getKey: () => null,
    unsubscribe: vi.fn(async () => true),
  };
  let current: typeof subscription | null = null;
  const subscribe = vi.fn(async () => {
    current = subscription;
    return subscription;
  });
  subscription.unsubscribe.mockImplementation(async () => {
    current = null;
    return true;
  });
  const registration = {
    active: { scriptURL: "https://app.usegram.app/sw.js" },
    pushManager: { getSubscription: vi.fn(async () => current), subscribe },
  };
  const register = vi.fn(async () => registration);
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register,
      getRegistration: vi.fn(async () => registration),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  });
  vi.stubGlobal("PushManager", function PushManager() {});
  vi.stubEnv("VITE_GRAM_API_URL", "https://api.example");
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      auth: headers.get("authorization"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.pathname === "/v1/capabilities") {
      return new Response(JSON.stringify({ webPush: options.webPush ?? true }), { status: 200 });
    }
    if (url.pathname === "/v1/push/vapid-public-key") {
      return new Response(JSON.stringify({ publicKey: VAPID, keyId: "k1" }), { status: 200 });
    }
    if (url.pathname === "/v1/push/subscriptions/current" && init?.method === "PUT") {
      return new Response(JSON.stringify({ subscriptionId: "sub1", deviceId: "0123456789abcdef", createdAt: "x" }), {
        status: 200,
      });
    }
    if (url.pathname === "/v1/push/subscriptions/current" && init?.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, requestPermission, subscribe, register, subscription, setPermission: (p: NotificationPermission) => (permission = p) };
}

function storeTokens(account: string, access = "tok-" + account) {
  sessionStorage.setItem("gram-api-tokens:" + account, JSON.stringify({ access, refresh: "r" }));
}

function storeAccounts(...accounts: string[]) {
  localStorage.setItem(
    "gram-accounts-v1",
    JSON.stringify(accounts.map((accountId) => ({ accountId, network: "mainnet", addedAt: "x", lastActiveAt: "x" }))),
  );
}

describe("push client", () => {
  beforeEach(() => {
    resetPushCapabilityForTests();
  });

  it("treats a missing or false capability as off", async () => {
    vi.stubEnv("VITE_GRAM_API_URL", "https://api.example");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    expect(await webPushCapability()).toBe(false);
    resetPushCapabilityForTests();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ webPush: "yes" }), { status: 200 })));
    expect(await webPushCapability()).toBe(false);
  });

  it("asks for permission only from the tap, then subscribes with the server key and registers the account", async () => {
    const env = stubPushEnvironment();
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    await syncPushRegistrations();
    expect(env.requestPermission).not.toHaveBeenCalled();
    expect(env.register).not.toHaveBeenCalled();

    expect(await enablePushFromTap()).toBe("enabled");
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
    expect(await navigator.serviceWorker.getRegistration("/")).toBeTruthy();
    expect(env.subscribe).toHaveBeenCalledWith(expect.objectContaining({ userVisibleOnly: true }));
    const put = env.calls.find((call) => call.method === "PUT");
    expect(put?.auth).toBe("Bearer tok-0.0.100");
    expect(put?.body).toEqual({
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      keys: { p256dh: "B".repeat(87), auth: "C".repeat(22) },
      expirationTime: null,
    });
    expect(registeredPushAccounts()["0.0.100"]?.subscriptionId).toBe("sub1");
  });

  it("registers every signed-in account on this device", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    storeAccounts("0.0.100", "0.0.200");
    storeTokens("0.0.100");
    storeTokens("0.0.200");
    await enablePushFromTap();
    const puts = env.calls.filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.auth).sort()).toEqual(["Bearer tok-0.0.100", "Bearer tok-0.0.200"]);
  });

  it("does not subscribe when permission is denied", async () => {
    const env = stubPushEnvironment({ permission: "denied" });
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    expect(await enablePushFromTap()).toBe("denied");
    expect(env.requestPermission).not.toHaveBeenCalled();
    expect(env.subscribe).not.toHaveBeenCalled();
    expect(localStorage.getItem(PUSH_ENABLED_KEY)).toBeNull();
  });

  it("unsubscribes on the server and in the browser when turned off", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    await enablePushFromTap();
    await disablePush();
    expect(env.calls.some((call) => call.method === "DELETE" && call.auth === "Bearer tok-0.0.100")).toBe(true);
    expect(env.subscription.unsubscribe).toHaveBeenCalled();
    expect(localStorage.getItem(PUSH_ENABLED_KEY)).toBeNull();
    expect(localStorage.getItem(PUSH_STATE_KEY)).toBeNull();
  });

  it("removes one account's registration on sign-out and keeps the others", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    storeAccounts("0.0.100", "0.0.200");
    storeTokens("0.0.100");
    storeTokens("0.0.200");
    await enablePushFromTap();
    await releaseAccountPush("0.0.100", "captured-token");
    const deletes = env.calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.auth)).toEqual(["Bearer captured-token"]);
    expect(Object.keys(registeredPushAccounts())).toEqual(["0.0.200"]);
    expect(env.subscription.unsubscribe).not.toHaveBeenCalled();
  });

  it("drops the browser subscription when the last account signs out", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    await enablePushFromTap();
    await releaseAccountPush("0.0.100", "captured-token");
    expect(env.subscription.unsubscribe).toHaveBeenCalled();
    expect(localStorage.getItem(PUSH_ENABLED_KEY)).toBeNull();
  });

  it("forgets a reset or revoked device's registration and re-registers on the next sync", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    await enablePushFromTap();
    await forgetAccountPush("0.0.100");
    expect(env.calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect(registeredPushAccounts()).toEqual({});
    await syncPushRegistrations();
    expect(env.calls.filter((call) => call.method === "PUT")).toHaveLength(2);
  });

  it("background sync never asks for permission", async () => {
    const env = stubPushEnvironment({ permission: "default" });
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    localStorage.setItem(PUSH_ENABLED_KEY, "1");
    await syncPushRegistrations();
    expect(env.requestPermission).not.toHaveBeenCalled();
    expect(env.subscribe).not.toHaveBeenCalled();
  });

  it("refuses a malformed VAPID key", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith("/v1/push/vapid-public-key")) {
          return new Response(JSON.stringify({ publicKey: "BAAA", keyId: "k1" }), { status: 200 });
        }
        return inner(input, init);
      }),
    );
    expect(await enablePushFromTap()).toBe("failed");
    expect(env.subscribe).not.toHaveBeenCalled();
  });

  it("detects iOS Safari outside the installed app", () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
    );
    expect(pushEnvironment()).toBe("ios-install");
    Object.defineProperty(navigator, "standalone", { configurable: true, value: true });
    stubPushEnvironment();
    expect(pushEnvironment()).toBe("ok");
    Object.defineProperty(navigator, "standalone", { configurable: true, value: false });
  });
});

describe("push settings UI", () => {
  function openNotifications() {
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.100" }));
    renderApp("/settings/notifications", composerRuntime());
  }

  it("never asks for permission on render and asks only on the toggle tap", async () => {
    const env = stubPushEnvironment();
    storeAccounts("0.0.100");
    storeTokens("0.0.100");
    openNotifications();
    const toggle = await screen.findByRole("switch", { name: "Notifications on this device" });
    expect(env.requestPermission).not.toHaveBeenCalled();
    await userEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(env.requestPermission).toHaveBeenCalledTimes(1);
  });

  it("explains a denied permission and leaves the toggle off", async () => {
    const env = stubPushEnvironment();
    (env.requestPermission as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      env.setPermission("denied");
      return "denied";
    });
    openNotifications();
    const toggle = await screen.findByRole("switch", { name: "Notifications on this device" });
    await userEvent.click(toggle);
    expect(await screen.findByText(/Notifications are blocked for Gram/)).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-checked", "false");
  });

  it("shows Home Screen instructions instead of a toggle on iOS when not installed", async () => {
    stubPushEnvironment();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
    );
    openNotifications();
    expect(await screen.findByText("Add Gram to your Home Screen to get notifications")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Notifications on this device" })).not.toBeInTheDocument();
  });

  it("hides the push setting when the capability is off", async () => {
    const env = stubPushEnvironment({ webPush: false });
    openNotifications();
    await screen.findByText("Message notifications");
    await waitFor(() => expect(env.calls.some((call) => call.path === "/v1/capabilities")).toBe(true));
    expect(screen.queryByText("Notifications on this device")).not.toBeInTheDocument();
    expect(env.register).not.toHaveBeenCalled();
  });

  it("shows nothing and registers no service worker inside a frame or on /embed", async () => {
    const env = stubPushEnvironment({ permission: "granted" });
    const top = vi.spyOn(window, "top", "get").mockReturnValue({} as Window);
    openNotifications();
    await screen.findByText("Message notifications");
    expect(screen.queryByText("Notifications on this device")).not.toBeInTheDocument();
    expect(await enablePushFromTap()).toBe("unavailable");
    expect(env.register).not.toHaveBeenCalled();
    expect(env.requestPermission).not.toHaveBeenCalled();
    top.mockRestore();
  });
});

describe("push cleanup on chat-service lifecycle", () => {
  function stubPushGlobals(calls: Call[]) {
    const env = stubPushEnvironment({ permission: "granted" });
    const inner = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "https://gram.test");
        if (url.pathname.startsWith("/v1/push/") || url.pathname === "/v1/capabilities") return inner(input, init);
        calls.push({ method: init?.method ?? "GET", path: url.pathname, auth: null, body: undefined });
        return new Response("{}", { status: 404 });
      }),
    );
    return env;
  }

  function markRegistered(accounts: string[]) {
    localStorage.setItem(PUSH_ENABLED_KEY, "1");
    localStorage.setItem(
      PUSH_STATE_KEY,
      JSON.stringify({
        keyId: "k1",
        accounts: Object.fromEntries(accounts.map((a) => [a, { subscriptionId: "sub-" + a, deviceId: null }])),
      }),
    );
  }

  it("deletes this account's push registration on sign-out, before its tokens are cleared", async () => {
    const f = await fixture();
    const chat = f.service();
    await chat.ensureReady(f.wallet());
    const calls: Call[] = [];
    const env = stubPushGlobals(calls);
    markRegistered([A]);
    const token = sessionStorage.getItem("gram-api-tokens:" + A);
    expect(token).toBeTruthy();
    await chat.signOutAccount?.(A);
    const deletes = env.calls.filter((call) => call.method === "DELETE" && call.path === "/v1/push/subscriptions/current");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.auth).toBe("Bearer " + (JSON.parse(token!) as { access: string }).access);
    expect(registeredPushAccounts()).toEqual({});
  });

  it("deletes the push registration on disconnect (Log out)", async () => {
    const f = await fixture();
    const chat = f.service();
    await chat.ensureReady(f.wallet());
    const calls: Call[] = [];
    const env = stubPushGlobals(calls);
    markRegistered([A]);
    chat.disconnect();
    await vi.waitFor(() =>
      expect(env.calls.filter((call) => call.method === "DELETE" && call.path === "/v1/push/subscriptions/current")).toHaveLength(1),
    );
  });

  it("drops the push registration when this device is revoked", async () => {
    const f = await fixture();
    const chat = f.service();
    await chat.ensureReady(f.wallet());
    const current = chat.currentDeviceId();
    expect(current).toBeTruthy();
    const calls: Call[] = [];
    const env = stubPushGlobals(calls);
    markRegistered([A]);
    await chat.revokeDevice(current!).catch(() => undefined);
    expect(env.calls.filter((call) => call.method === "DELETE" && call.path === "/v1/push/subscriptions/current")).toHaveLength(1);
    expect(registeredPushAccounts()).toEqual({});
  });

  it("drops the old registration on device reset", async () => {
    const f = await fixture();
    const { chat } = await corruptStart(f);
    const calls: Call[] = [];
    stubPushGlobals(calls);
    await settlePushQueue();
    markRegistered([A]);
    await chat.resetDevice!(f.wallet(), { confirmed: true });
    expect(registeredPushAccounts()).toEqual({});
    expect(localStorage.getItem(PUSH_ENABLED_KEY)).toBe("1");
  });
});

describe("embed isolation (CL-10)", () => {
  it("embed sources never register a service worker or render push UI", () => {
    for (const file of ["main.tsx", "EmbedApp.tsx", "pair-wallet.ts", "iframe-guard.ts"]) {
      const source = readFileSync(join(rootDir, "src/embed", file), "utf8");
      expect(source).not.toMatch(/serviceWorker|web-push|DevicePushSettings/);
    }
    const embedHtml = readFileSync(join(rootDir, "embed.html"), "utf8");
    expect(embedHtml).not.toContain("serviceWorker");
  });
});
