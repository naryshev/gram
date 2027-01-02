import { readThreadSessionApps } from "./app-session-leaves.js";
import { useSyncExternalStore } from "react";
import { useSession } from "../state/session.js";
import { applyDirectorySnapshot, type DirectorySnapshotDevice } from "./directory.js";
import { LiveDirectory } from "./live-directory.js";
import { directoryTopicId } from "./config.js";
import type { MirrorClient } from "./mirror.js";
import { verifyRegistryApp, type VerifiedApp } from "./app-registry.js";
import {
  allowedContextUrl,
  ensureContextKey,
  isConversationHandle,
  openContextEnvelope,
  type ContextKeyPair,
} from "./app-context-crypto.js";
import { isAppId, isConversationId } from "./app-text.js";
import { parseAccountId } from "./account.js";
import { createMessagingApi, isObject, type MessagingApi } from "./messaging-api.js";

export type ChatConsent = "none" | "allowed" | "revoked";

export interface ConnectedApp {
  appId: string;
  chat: ChatConsent;
  notify: string;
  verified: VerifiedApp | null;
}

export interface ThreadApp {
  appId: string;
  conversationId: string;
  linked: boolean;
  /** From a verified `/ses:` MLS leaf plus the verified registry; null otherwise. */
  via: string | null;
  providedBy: string;
  title: string | null;
  href: string | null;
  consent: ChatConsent;
}

export interface AppConsentState {
  accountId: string | null;
  consentEnabled: boolean;
  contextEnabled: boolean;
  apps: ConnectedApp[];
  threads: Record<string, ThreadApp[]>;
  conversations: Record<string, string>;
  businessAccounts: Record<string, boolean>;
}


const EMPTY: AppConsentState = {
  accountId: null,
  consentEnabled: false,
  contextEnabled: false,
  apps: [],
  threads: {},
  conversations: {},
  businessAccounts: {},
};

let state: AppConsentState = EMPTY;
const listeners = new Set<() => void>();
let generation = 0;
let api: MessagingApi = createMessagingApi();
let mirror: Pick<MirrorClient, "getAccount"> | null = null;
let contextKey: { account: string; key: Promise<ContextKeyPair | null> } | null = null;
const registry = new Map<string, Promise<VerifiedApp | null>>();
const highestRevision = new Map<string, number>();

function emit(next: AppConsentState) {
  state = next;
  for (const l of listeners) l();
}

export function configureAppConsent(options: { api?: MessagingApi; mirror?: Pick<MirrorClient, "getAccount"> }) {
  if (options.api) api = options.api;
  if (options.mirror) mirror = options.mirror;
}

export function resetAppConsent() {
  generation += 1;
  contextKey = null;
  registry.clear();
  emit(EMPTY);
}

function stale(gen: number, account: string) {
  return gen !== generation || useSession.getState().session?.accountId !== account;
}

export function useAppConsentState(): AppConsentState {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
  const account = useSession((s) => s.session?.accountId ?? null);
  return snap.accountId === account ? snap : EMPTY;
}

async function capabilities(): Promise<{ consent: boolean; context: boolean }> {
  if (!api.configured()) return { consent: false, context: false };
  try {
    const caps = await api.get("", "/v1/capabilities", false);
    if (!isObject(caps)) return { consent: false, context: false };
    return { consent: caps.appConsent === true, context: caps.conversationContext === true };
  } catch {
    return { consent: false, context: false };
  }
}

function verifiedApp(appId: string): Promise<VerifiedApp | null> {
  const cached = registry.get(appId);
  if (cached) return cached;
  const m = mirror;
  const p = (async () => {
    if (!m || !isAppId(appId)) return null;
    const entry = await api.get("", `/v1/notify/dapps/${appId}`, false).catch(() => null);
    return verifyRegistryApp(entry, appId, m);
  })();
  registry.set(appId, p);
  void p.then((v) => {
    if (!v) registry.delete(appId);
  });
  return p;
}

async function listConsents(account: string): Promise<ConnectedApp[]> {
  const out: ConnectedApp[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}&limit=100` : "?limit=100";
    const res = await api.get(account, "/v1/me/apps" + query);
    if (!isObject(res) || !Array.isArray(res.apps)) break;
    for (const row of res.apps) {
      if (!isObject(row) || !isAppId(row.appId)) continue;
      const chat = row.chat === "allowed" || row.chat === "revoked" ? row.chat : "none";
      out.push({
        appId: row.appId,
        chat,
        notify: typeof row.notify === "string" ? row.notify : "none",
        verified: await verifiedApp(row.appId),
      });
    }
    cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
    if (!cursor) break;
  }
  return out;
}

interface ConversationRow {
  id: string;
  kind: string;
  members: string[];
}

async function conversations(account: string): Promise<ConversationRow[]> {
  const res = await api.get(account, "/v1/conversations").catch(() => null);
  if (!isObject(res) || !Array.isArray(res.conversations)) return [];
  const rows: ConversationRow[] = [];
  for (const c of res.conversations) {
    if (!isObject(c) || !isConversationId(c.id) || typeof c.kind !== "string") continue;
    const members = Array.isArray(c.members) ? c.members.filter((m): m is string => typeof m === "string") : [];
    rows.push({ id: c.id, kind: c.kind, members });
  }
  return rows;
}

export function threadKeyForConversation(row: { id: string; kind: string; members: string[] }, account: string): string | null {
  if (row.kind === "dm") {
    const peer = row.members.find((m) => m !== account);
    return peer ?? (row.members.includes(account) ? account : null);
  }
  return "group:" + row.id;
}

async function verifiedDirectory(account: string) {
  const topic = directoryTopicId();
  if (!topic || !mirror) return null;
  const res = await api.get(account, `/v1/directory/${encodeURIComponent(account)}`).catch(() => null);
  if (!isObject(res) || !Array.isArray(res.devices)) return null;
  const devices = res.devices.filter(isObject) as unknown as DirectorySnapshotDevice[];
  const verified = await applyDirectorySnapshot({
    directory: new LiveDirectory(),
    mirror: mirror as MirrorClient,
    directoryTopic: topic,
    account: account as never,
    devices,
    activeDevices: new Map(),
    revoked: new Set(),
  }).catch(() => []);
  return { raw: res.devices.filter(isObject), verified };
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function threadApps(
  account: string,
  conversationId: string,
  sessionApps: readonly string[],
  consents: ConnectedApp[],
  key: ContextKeyPair | null,
): Promise<ThreadApp[]> {
  const res = await api.get(account, `/v1/conversations/${encodeURIComponent(conversationId)}/context`).catch(() => null);
  const contexts = isObject(res) && Array.isArray(res.contexts) ? res.contexts.filter(isObject) : [];
  const out: ThreadApp[] = [];
  const seen = new Set<string>();
  for (const c of contexts) {
    if (!isAppId(c.appId) || c.conversationId !== conversationId || seen.has(c.appId)) continue;
    seen.add(c.appId);
    const app = await verifiedApp(c.appId);
    if (!app) continue;
    const consent = consents.find((a) => a.appId === c.appId)?.chat ?? "none";
    const entry: ThreadApp = {
      appId: c.appId,
      conversationId,
      linked: true,
      via: sessionApps.includes(c.appId) ? `via ${app.name} (${app.domain})` : null,
      providedBy: `Provided by ${app.name} (${app.domain})`,
      title: null,
      href: null,
      consent,
    };
    const revision = typeof c.revision === "number" && Number.isInteger(c.revision) ? c.revision : 0;
    const revKey = `${account}|${conversationId}|${c.appId}`;
    if (
      key &&
      c.sealed &&
      isConversationHandle(c.conversationHandle) &&
      revision >= 1 &&
      revision >= (highestRevision.get(revKey) ?? 0)
    ) {
      const handle = c.conversationHandle;
      const opened = await openContextEnvelope({
        sealed: c.sealed,
        account,
        key,
        conversationHandle: handle,
        appId: c.appId,
        revision,
        signers: {
          appSigningKey: app.signingPublicKey,
          appSigningKeyId: app.signingKeyId,
          deviceKey: async (signerAccount, deviceId) => {
            const dir = await verifiedDirectory(signerAccount);
            const hit = dir?.verified.find((b) => b.deviceId === deviceId && b.account === signerAccount);
            return hit ? hexToBytes(hit.deviceSigningKeyHex) : null;
          },
        },
      });
      if (opened) {
        highestRevision.set(revKey, revision);
        entry.title = opened.title;
        entry.href = allowedContextUrl(opened.url, app.domains);
      }
    }
    out.push(entry);
  }
  for (const appId of sessionApps) {
    if (seen.has(appId)) continue;
    const app = await verifiedApp(appId);
    if (!app) continue;
    out.push({
      appId,
      conversationId,
      linked: false,
      via: `via ${app.name} (${app.domain})`,
      providedBy: `Provided by ${app.name} (${app.domain})`,
      title: null,
      href: null,
      consent: consents.find((a) => a.appId === appId)?.chat ?? "none",
    });
  }
  return out;
}

export async function refreshAppConsent(account: string): Promise<void> {
  if (!parseAccountId(account).ok) return;
  const gen = ++generation;
  registry.clear();
  const caps = await capabilities();
  if (stale(gen, account)) return;
  if (!caps.consent && !caps.context) {
    emit({ ...EMPTY, accountId: account });
    return;
  }
  const consents = caps.consent ? await listConsents(account).catch(() => []) : [];
  if (stale(gen, account)) return;
  const threads: Record<string, ThreadApp[]> = {};
  const conversationIds: Record<string, string> = {};
  if (caps.context) {
    if (!contextKey || contextKey.account !== account) {
      contextKey = { account, key: ensureContextKey(account, api).catch(() => null) };
    }
    const key = await contextKey.key;
    if (stale(gen, account)) return;
    for (const row of await conversations(account)) {
      const threadKey = threadKeyForConversation(row, account);
      if (!threadKey) continue;
      conversationIds[threadKey] = row.id;
      const sessionApps = (await readThreadSessionApps(account, threadKey).catch(() => [])) ?? [];
      const apps = await threadApps(account, row.id, sessionApps, consents, key);
      if (apps.length > 0) threads[threadKey] = apps;
    }
  }
  if (stale(gen, account)) return;
  emit({ ...state, accountId: account, consentEnabled: caps.consent, contextEnabled: caps.context, apps: consents, threads, conversations: conversationIds });
}

export async function revokeChatConsent(account: string, appId: string): Promise<void> {
  if (!isAppId(appId)) return;
  await api.send(account, "DELETE", `/v1/me/apps/${appId}/chat`);
  if (useSession.getState().session?.accountId !== account) return;
  await refreshAppConsent(account);
}

export async function linkConversationApp(account: string, conversationId: string, appId: string) {
  if (!isConversationId(conversationId) || !isAppId(appId)) return;
  await api.send(account, "PUT", `/v1/conversations/${encodeURIComponent(conversationId)}/apps/${appId}`, {});
  if (useSession.getState().session?.accountId !== account) return;
  await refreshAppConsent(account);
}

export async function unlinkConversationApp(account: string, conversationId: string, appId: string) {
  if (!isConversationId(conversationId) || !isAppId(appId)) return;
  await api.send(account, "DELETE", `/v1/conversations/${encodeURIComponent(conversationId)}/apps/${appId}`);
  if (useSession.getState().session?.accountId !== account) return;
  await refreshAppConsent(account);
}

export async function refreshBusinessLabel(account: string, peer: string): Promise<void> {
  if (!state.contextEnabled && !state.consentEnabled) return;
  if (!parseAccountId(peer).ok || peer in state.businessAccounts) return;
  const gen = generation;
  const topic = directoryTopicId();
  let business = false;
  if (topic && mirror) {
    const res = await api.get(account, `/v1/directory/${encodeURIComponent(peer)}`).catch(() => null);
    if (isObject(res) && Array.isArray(res.devices)) {
      const devices = res.devices.filter(isObject);
      const verified = await applyDirectorySnapshot({
        directory: new LiveDirectory(),
        mirror: mirror as MirrorClient,
        directoryTopic: topic,
        account: peer as never,
        devices: devices as unknown as DirectorySnapshotDevice[],
        activeDevices: new Map(),
        revoked: new Set(),
      }).catch(() => []);
      business = devices.some(
        (d) => d.kind === "business" && d.status === "active" && verified.some((b) => b.deviceId === d.deviceId),
      );
    }
  }
  if (gen !== generation || useSession.getState().session?.accountId !== account || state.accountId !== account) return;
  emit({ ...state, businessAccounts: { ...state.businessAccounts, [peer]: business } });
}

/** App-started thread whose app the user has not allowed: shown in Requests. */
export function isAppRequest(apps: readonly ThreadApp[] | undefined): boolean {
  return Boolean(apps?.some((a) => a.via !== null && a.consent !== "allowed"));
}
