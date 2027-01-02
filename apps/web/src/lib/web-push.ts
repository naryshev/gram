import { gramApiUrl } from "./config.js";
import { readStoredTokens } from "./api-session.js";
import { readStoredAccounts } from "./multi-account.js";

export const PUSH_SW_URL = "/sw.js";
export const PUSH_WAKE_MESSAGE = "gram-push-wake";
export const PUSH_ENABLED_KEY = "gram-web-push-enabled";
export const PUSH_STATE_KEY = "gram-web-push-state";
export const IOS_INSTALL_HINT = "Add Gram to your Home Screen to get notifications";

const CHANGE_EVENT = "gram-web-push-change";
const ACCOUNT_RE = /^0\.0\.[0-9]+$/;
const DEVICE_RE = /^[0-9a-f]{16}$/;

export interface PushAccountRecord {
  deviceId: string | null;
  subscriptionId: string;
}

interface PushState {
  keyId: string | null;
  accounts: Record<string, PushAccountRecord>;
}

export interface PushBridge {
  activeAccount(): string | null;
  accessToken(): string | null;
  refresh(): Promise<unknown>;
}

let bridge: PushBridge | null = null;
let capability: Promise<boolean> | null = null;
let queue: Promise<unknown> = Promise.resolve();

export function setPushBridge(next: PushBridge | null): void {
  bridge = next;
}

function serial<T>(run: () => Promise<T>): Promise<T> {
  const next = queue.then(run, run);
  queue = next.catch(() => undefined);
  return next;
}

function emitChange(): void {
  try {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {
    // No window.
  }
}

export function onPushChange(listener: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, listener);
  return () => window.removeEventListener(CHANGE_EVENT, listener);
}

export function pushPreferenceOn(): boolean {
  try {
    return localStorage.getItem(PUSH_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

function writePreference(on: boolean): void {
  try {
    if (on) localStorage.setItem(PUSH_ENABLED_KEY, "1");
    else localStorage.removeItem(PUSH_ENABLED_KEY);
  } catch {
    // Storage unavailable.
  }
  emitChange();
}

function readState(): PushState {
  try {
    const raw = localStorage.getItem(PUSH_STATE_KEY);
    if (!raw) return { keyId: null, accounts: {} };
    const parsed = JSON.parse(raw) as Partial<PushState>;
    const accounts: Record<string, PushAccountRecord> = {};
    if (parsed.accounts && typeof parsed.accounts === "object") {
      for (const [account, record] of Object.entries(parsed.accounts)) {
        if (!ACCOUNT_RE.test(account) || !record || typeof record !== "object") continue;
        const r = record as Partial<PushAccountRecord>;
        if (typeof r.subscriptionId !== "string") continue;
        accounts[account] = {
          subscriptionId: r.subscriptionId,
          deviceId: typeof r.deviceId === "string" && DEVICE_RE.test(r.deviceId) ? r.deviceId : null,
        };
      }
    }
    return { keyId: typeof parsed.keyId === "string" ? parsed.keyId : null, accounts };
  } catch {
    return { keyId: null, accounts: {} };
  }
}

function writeState(state: PushState): void {
  try {
    if (!state.keyId && Object.keys(state.accounts).length === 0) localStorage.removeItem(PUSH_STATE_KEY);
    else localStorage.setItem(PUSH_STATE_KEY, JSON.stringify(state));
  } catch {
    // Storage unavailable.
  }
}

export function registeredPushAccounts(): Record<string, PushAccountRecord> {
  return readState().accounts;
}

export function isFramedContext(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

export function isEmbedPath(pathname: string = location.pathname): boolean {
  return (
    pathname === "/embed" ||
    pathname.startsWith("/embed/") ||
    pathname === "/embed.html" ||
    pathname.startsWith("/embed.html/") ||
    pathname === "/embed-chat.html" ||
    pathname === "/embed-chat.html/"
  );
}

export function isIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPhone|iPad|iPod/i.test(navigator.userAgent || "") ||
    (navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1)
  );
}

export function isInstalledApp(): boolean {
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  let displayMode = false;
  try {
    displayMode = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
  } catch {
    displayMode = false;
  }
  return standalone || displayMode;
}

export function pushSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export type PushEnvironment = "ok" | "ios-install" | "unsupported" | "framed";

export function pushEnvironment(): PushEnvironment {
  if (isFramedContext() || isEmbedPath()) return "framed";
  if (isIOS() && !isInstalledApp()) return "ios-install";
  if (!pushSupported()) return "unsupported";
  return "ok";
}

export function notificationPermission(): NotificationPermission | "unsupported" {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function webPushCapability(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  if (!capability) {
    capability = (async () => {
      const base = gramApiUrl();
      if (!base) return false;
      try {
        const res = await fetchImpl(base + "/v1/capabilities", { headers: { accept: "application/json" } });
        if (!res.ok) return false;
        const data: unknown = await res.json();
        return isObject(data) && data.webPush === true;
      } catch {
        return false;
      }
    })();
  }
  return capability;
}

export function resetPushCapabilityForTests(): void {
  capability = null;
}

interface ApiResult {
  status: number;
  body: unknown;
}

async function accountFetch(
  accountId: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult> {
  const base = gramApiUrl();
  if (!base) return { status: 0, body: null };
  const active = bridge?.activeAccount() === accountId;
  const tokenFor = () =>
    (active ? bridge?.accessToken() : null) ?? readStoredTokens(accountId)?.access ?? null;
  const run = async (token: string | null) => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let parsed: unknown = null;
    try {
      parsed = res.status === 204 ? null : await res.json();
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  };
  const sent = tokenFor();
  if (!sent) return { status: 401, body: null };
  let result = await run(sent);
  if (result.status === 401 && active && bridge) {
    try {
      await bridge.refresh();
    } catch {
      return result;
    }
    if (bridge.activeAccount() !== accountId) return result;
    const next = tokenFor();
    if (next && next !== sent) result = await run(next);
  }
  return result;
}

function decodeB64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function encodeB64Url(bytes: ArrayBuffer | null): string | null {
  if (!bytes) return null;
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function fetchVapidKey(): Promise<{ key: Uint8Array<ArrayBuffer>; keyId: string } | null> {
  const base = gramApiUrl();
  if (!base) return null;
  try {
    const res = await fetch(base + "/v1/push/vapid-public-key", { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!isObject(data) || typeof data.publicKey !== "string" || typeof data.keyId !== "string") return null;
    const key = decodeB64Url(data.publicKey);
    if (!key || key.length !== 65 || key[0] !== 4) return null;
    return { key: key, keyId: data.keyId };
  } catch {
    return null;
  }
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported() || isFramedContext() || isEmbedPath()) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration("/");
    if (existing && existing.active?.scriptURL.endsWith(PUSH_SW_URL)) return existing;
    return await navigator.serviceWorker.register(PUSH_SW_URL, { scope: "/" });
  } catch {
    return null;
  }
}

function sameKey(subscription: PushSubscription, key: Uint8Array<ArrayBuffer>): boolean {
  const current = subscription.options?.applicationServerKey;
  if (!current) return true;
  const bytes = new Uint8Array(current);
  if (bytes.length !== key.length) return false;
  return bytes.every((b, i) => b === key[i]);
}

async function browserSubscription(create: boolean): Promise<PushSubscription | null> {
  const reg = await registration();
  if (!reg) return null;
  const state = readState();
  let sub = await reg.pushManager.getSubscription();
  if (!create) return sub;
  const vapid = await fetchVapidKey();
  if (!vapid) return null;
  if (sub && (!sameKey(sub, vapid.key) || (state.keyId !== null && state.keyId !== vapid.keyId))) {
    await sub.unsubscribe().catch(() => false);
    sub = null;
    writeState({ keyId: vapid.keyId, accounts: {} });
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapid.key });
    writeState({ keyId: vapid.keyId, accounts: readState().accounts });
  } else if (state.keyId !== vapid.keyId) {
    writeState({ keyId: vapid.keyId, accounts: state.accounts });
  }
  return sub;
}

function subscriptionBody(sub: PushSubscription): Record<string, unknown> | null {
  const json = sub.toJSON();
  const endpoint = json.endpoint ?? sub.endpoint;
  const p256dh = json.keys?.p256dh ?? encodeB64Url(sub.getKey("p256dh"));
  const auth = json.keys?.auth ?? encodeB64Url(sub.getKey("auth"));
  if (!endpoint || !endpoint.startsWith("https://") || endpoint.length > 1024 || !p256dh || !auth) return null;
  return { endpoint, keys: { p256dh, auth }, expirationTime: json.expirationTime ?? null };
}

async function registerAccount(accountId: string, sub: PushSubscription): Promise<boolean> {
  const body = subscriptionBody(sub);
  if (!body) return false;
  const res = await accountFetch(accountId, "PUT", "/v1/push/subscriptions/current", body);
  if (res.status !== 200 || !isObject(res.body) || typeof res.body.subscriptionId !== "string") return false;
  const state = readState();
  state.accounts[accountId] = {
    subscriptionId: res.body.subscriptionId,
    deviceId: typeof res.body.deviceId === "string" ? res.body.deviceId : null,
  };
  writeState(state);
  return true;
}

async function deleteServerSubscription(accountId: string): Promise<void> {
  await accountFetch(accountId, "DELETE", "/v1/push/subscriptions/current").catch(() => undefined);
}

async function dropBrowserSubscription(): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    const sub = await reg?.pushManager.getSubscription();
    if (sub) await sub.unsubscribe();
  } catch {
    // Best effort.
  }
}

function candidateAccounts(): string[] {
  const ids = new Set<string>();
  for (const entry of readStoredAccounts()) ids.add(entry.accountId);
  const active = bridge?.activeAccount();
  if (active) ids.add(active);
  return [...ids].filter((id) => ACCOUNT_RE.test(id));
}

async function syncRegistrations(): Promise<void> {
  if (!pushPreferenceOn() || pushEnvironment() !== "ok") return;
  if (!(await webPushCapability())) return;
  if (notificationPermission() !== "granted") return;
  const sub = await browserSubscription(true);
  if (!sub) return;
  for (const accountId of candidateAccounts()) {
    if (!pushPreferenceOn()) return;
    await registerAccount(accountId, sub);
  }
  emitChange();
}

export function syncPushRegistrations(): Promise<void> {
  return serial(syncRegistrations);
}

export type EnablePushResult = "enabled" | "denied" | "unavailable" | "failed";

/** Call directly from the toggle's click handler: the permission prompt must run inside the tap. */
export async function enablePushFromTap(): Promise<EnablePushResult> {
  if (pushEnvironment() !== "ok") return "unavailable";
  let permission = notificationPermission();
  if (permission === "default") {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = "denied";
    }
  }
  if (permission !== "granted") return "denied";
  if (!(await webPushCapability())) return "unavailable";
  return serial(async () => {
    const sub = await browserSubscription(true).catch(() => null);
    if (!sub) return "failed";
    writePreference(true);
    let registered = 0;
    for (const accountId of candidateAccounts()) {
      if (await registerAccount(accountId, sub)) registered += 1;
    }
    emitChange();
    return registered > 0 ? "enabled" : "failed";
  }).then(async (result) => {
    if (result === "failed") {
      writePreference(false);
      await serial(dropBrowserSubscription);
    }
    return result as EnablePushResult;
  });
}

export function disablePush(): Promise<void> {
  writePreference(false);
  return serial(async () => {
    for (const accountId of Object.keys(readState().accounts)) {
      await deleteServerSubscription(accountId);
    }
    await dropBrowserSubscription();
    writeState({ keyId: null, accounts: {} });
    emitChange();
  });
}

/**
 * Removes this account's push registration before its tokens are cleared.
 * Pass the account's access token when the caller is about to discard it.
 */
export function releaseAccountPush(accountId: string, accessToken?: string | null): Promise<void> {
  return serial(async () => {
    const state = readState();
    const known = accountId in state.accounts;
    if (!known && !pushPreferenceOn()) return;
    if (accessToken && bridge?.activeAccount() !== accountId) {
      const base = gramApiUrl();
      if (base) {
        await fetch(base + "/v1/push/subscriptions/current", {
          method: "DELETE",
          headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
        }).catch(() => undefined);
      }
    } else {
      await deleteServerSubscription(accountId);
    }
    delete state.accounts[accountId];
    const others = readStoredAccounts().some(
      (entry) => entry.accountId !== accountId && readStoredTokens(entry.accountId) !== null,
    );
    if (!others) {
      await dropBrowserSubscription();
      writePreference(false);
      writeState({ keyId: null, accounts: {} });
    } else {
      writeState(state);
    }
    emitChange();
  });
}

/** The device was reset or revoked: drop its registration; the next sync registers the new device. */
export function forgetAccountPush(accountId: string): Promise<void> {
  return serial(async () => {
    const state = readState();
    if (!(accountId in state.accounts) && !pushPreferenceOn()) return;
    try {
      await deleteServerSubscription(accountId);
    } finally {
      // A revoked device's DELETE is usually rejected, so invalidate the browser
      // endpoint locally. Keep the opt-in preference: the next sync after the
      // device is reset or linked again creates a new subscription.
      const others = readStoredAccounts().some(
        (entry) => entry.accountId !== accountId && readStoredTokens(entry.accountId) !== null,
      );
      if (!others) await dropBrowserSubscription();
      delete state.accounts[accountId];
      writeState(state);
      emitChange();
    }
  });
}

export function pushEnabledOnDevice(): boolean {
  return pushPreferenceOn() && notificationPermission() === "granted";
}
