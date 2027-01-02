import { create } from "zustand";
import type { StoredDevice } from "./device-keys.js";
import type { DeviceKeyStore } from "./keystore-idb.js";
import type { MirrorClient } from "./mirror.js";
import {
  createNotifyApiClient,
  type DappRegistryEntry,
  type DeliveredNotification,
  type NotifyApiClient,
  type NotifySubscription,
} from "./notify-api.js";
import { openNotification, verifyDappRegistry, type VerifiedDapp, type VerifiedNotification } from "./notify-crypto.js";
import {
  loadOrCreateNotifyDeviceKey,
  signNotifyDeviceKey,
  type LoadedNotifyKey,
} from "./notify-keys.js";

const SEEN_STORAGE_PREFIX = "gram-notify-seen:";
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface SeenEntry {
  firstSeenAt: number;
  acceptedAt: string;
  deleted?: boolean;
}

type SeenMap = Record<string, SeenEntry>;

function seenKey(dappId: string, notificationId: string): string {
  return `${dappId}:${notificationId}`;
}

function readSeenMap(accountId: string, nowMs = Date.now()): SeenMap {
  try {
    const raw = localStorage.getItem(SEEN_STORAGE_PREFIX + accountId);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: SeenMap = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const entry = val as Partial<SeenEntry>;
      if (
        typeof entry.firstSeenAt === "number" &&
        Number.isFinite(entry.firstSeenAt) &&
        typeof entry.acceptedAt === "string" &&
        nowMs - entry.firstSeenAt <= RETENTION_MS
      ) {
        out[key] = {
          firstSeenAt: entry.firstSeenAt,
          acceptedAt: entry.acceptedAt,
          ...(entry.deleted ? { deleted: true } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeSeenMap(accountId: string, map: SeenMap): void {
  try {
    localStorage.setItem(SEEN_STORAGE_PREFIX + accountId, JSON.stringify(map));
  } catch {
    // Ignore storage quota failures.
  }
}

export function clearNotifySeenForAccount(accountId: string): void {
  try {
    localStorage.removeItem(SEEN_STORAGE_PREFIX + accountId);
  } catch {
    // Ignore storage failures.
  }
}

export interface NotifyState {
  accountId: string | null;
  enabled: boolean;
  capabilitiesLoaded: boolean;
  loading: boolean;
  inbox: VerifiedNotification[];
  requests: VerifiedNotification[];
  subscriptions: NotifySubscription[];
  error: string | null;
  reset(accountId: string | null): void;
  setEnabled(enabled: boolean): void;
  setLoading(loading: boolean): void;
  setData(data: {
    inbox?: VerifiedNotification[];
    requests?: VerifiedNotification[];
    subscriptions?: NotifySubscription[];
    error?: string | null;
  }): void;
}

export const useNotifyStore = create<NotifyState>((set) => ({
  accountId: null,
  enabled: false,
  capabilitiesLoaded: false,
  loading: false,
  inbox: [],
  requests: [],
  subscriptions: [],
  error: null,
  reset(accountId) {
    set({
      accountId,
      loading: false,
      inbox: [],
      requests: [],
      subscriptions: [],
      error: null,
    });
  },
  setEnabled(enabled) {
    set({ enabled, capabilitiesLoaded: true });
  },
  setLoading(loading) {
    set({ loading });
  },
  setData(data) {
    set((prev) => ({
      inbox: data.inbox ?? prev.inbox,
      requests: data.requests ?? prev.requests,
      subscriptions: data.subscriptions ?? prev.subscriptions,
      error: data.error !== undefined ? data.error : prev.error,
    }));
  },
}));

export function unackedNotifyCount(items: readonly VerifiedNotification[]): number {
  let count = 0;
  for (const item of items) {
    if (!item.silent && !item.acked) count += 1;
  }
  return count;
}

export interface NotifyContextProvider {
  accountId: string;
  device: StoredDevice;
  store: DeviceKeyStore;
  getAccessToken: () => string | null;
  refreshAccessToken?: () => Promise<string | null>;
}

export interface NotifyService {
  checkCapabilities(): Promise<boolean>;
  syncForAccount(ctx: NotifyContextProvider): Promise<void>;
  refreshInbox(ctx: NotifyContextProvider): Promise<void>;
  refreshSubscriptions(ctx: NotifyContextProvider): Promise<void>;
  verifyDappFresh(dappId: string): Promise<VerifiedDapp | null>;
  allowDapp(ctx: NotifyContextProvider, dappId: string): Promise<void>;
  declineDapp(ctx: NotifyContextProvider, dappId: string): Promise<void>;
  muteDapp(ctx: NotifyContextProvider, dappId: string): Promise<void>;
  unsubscribeDapp(ctx: NotifyContextProvider, dappId: string): Promise<void>;
  ackNotification(ctx: NotifyContextProvider, dappId: string, notificationId: string): Promise<void>;
  deleteNotification(ctx: NotifyContextProvider, dappId: string, notificationId: string): Promise<void>;
  detach(nextAccountId?: string | null): void;
}

export function createNotifyService(options: {
  baseUrl: string | null;
  mirror: Pick<MirrorClient, "getAccount">;
  apiClient?: NotifyApiClient;
  fetch?: typeof fetch;
}): NotifyService {
  let generation = 0;
  let activeAccountId: string | null = null;
  let activeTokenGetter: () => string | null = () => null;
  let activeTokenRefresher: (() => Promise<string | null>) | undefined;
  let keyPublishedFor: string | null = null;

  const isStale = (gen: number, accountId: string) =>
    gen !== generation || activeAccountId !== accountId;

  const api: NotifyApiClient | null =
    options.apiClient ??
    (options.baseUrl
      ? createNotifyApiClient({
          baseUrl: options.baseUrl,
          getAccessToken: () => activeTokenGetter(),
          refreshAccessToken: () =>
            activeTokenRefresher ? activeTokenRefresher() : Promise.resolve(null),
          onNotFound: () => {
            void checkCapabilities();
          },
          fetch: options.fetch,
        })
      : null);

  async function checkCapabilities(): Promise<boolean> {
    if (!api) {
      useNotifyStore.getState().setEnabled(false);
      return false;
    }
    const { notifyApi } = await api.getCapabilities();
    useNotifyStore.getState().setEnabled(notifyApi);
    if (!notifyApi) {
      useNotifyStore.getState().setData({ inbox: [], requests: [], subscriptions: [], error: null });
    }
    return notifyApi;
  }

  function bindContext(ctx: NotifyContextProvider): number {
    if (activeAccountId !== ctx.accountId) {
      generation += 1;
      activeAccountId = ctx.accountId;
      keyPublishedFor = null;
      useNotifyStore.getState().reset(ctx.accountId);
    }
    activeTokenGetter = ctx.getAccessToken;
    activeTokenRefresher = ctx.refreshAccessToken;
    return generation;
  }

  async function ensureDeviceKeyPublished(
    ctx: NotifyContextProvider,
    gen: number,
  ): Promise<LoadedNotifyKey | null> {
    if (!api) return null;
    const deviceId = ctx.device.material.deviceId;
    const key = await loadOrCreateNotifyDeviceKey(ctx.store, deviceId);
    if (isStale(gen, ctx.accountId)) return null;
    const publishMarker = `${ctx.accountId}:${deviceId}:${key.publicKeyB64}`;
    if (keyPublishedFor !== publishMarker) {
      const signed = await signNotifyDeviceKey(ctx.device, key.publicKeyB64);
      if (isStale(gen, ctx.accountId)) return null;
      await api.putDeviceKey(signed);
      if (isStale(gen, ctx.accountId)) return null;
      keyPublishedFor = publishMarker;
    }
    return key;
  }

  async function verifyAndOpenList(
    deliveredList: DeliveredNotification[],
    ctx: NotifyContextProvider,
    key: LoadedNotifyKey,
    gen: number,
  ): Promise<VerifiedNotification[]> {
    if (!api || deliveredList.length === 0) return [];
    // Always refetch registry fresh for every display (C2: never reuse cached approved badge).
    const uniqueDappIds = [...new Set(deliveredList.map((item) => item.dappId))];
    const registryMap = new Map<string, DappRegistryEntry | null>();
    await Promise.all(
      uniqueDappIds.map(async (dappId) => {
        const entry = await api.getDapp(dappId).catch(() => null);
        registryMap.set(dappId, entry);
      }),
    );
    if (isStale(gen, ctx.accountId)) return [];

    const nowMs = Date.now();
    const seen = readSeenMap(ctx.accountId, nowMs);
    let seenDirty = false;
    const batchSeen = new Set<string>();
    const results: VerifiedNotification[] = [];

    for (const delivered of deliveredList) {
      const dedupKey = seenKey(delivered.dappId, delivered.notificationId);
      if (batchSeen.has(dedupKey)) continue;
      const prev = seen[dedupKey];
      if (prev) {
        // Drop if previously deleted or replayed with different acceptedAt.
        if (prev.deleted || prev.acceptedAt !== delivered.acceptedAt) continue;
      }
      const dapp = registryMap.get(delivered.dappId) ?? null;
      const opened = await openNotification({
        delivered,
        dapp,
        mirror: options.mirror,
        notifyKey: key,
        sessionAccount: ctx.accountId,
        sessionDeviceId: ctx.device.material.deviceId,
      });
      if (isStale(gen, ctx.accountId)) return [];
      if (!opened) continue;

      batchSeen.add(dedupKey);
      if (!prev) {
        seen[dedupKey] = { firstSeenAt: nowMs, acceptedAt: delivered.acceptedAt };
        seenDirty = true;
      }
      results.push(opened);
    }

    if (seenDirty && !isStale(gen, ctx.accountId)) {
      writeSeenMap(ctx.accountId, seen);
    }

    results.sort((a, b) => Date.parse(b.acceptedAt) - Date.parse(a.acceptedAt));
    return results;
  }

  async function refreshInbox(ctx: NotifyContextProvider): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    if (!useNotifyStore.getState().enabled) return;
    useNotifyStore.getState().setLoading(true);
    try {
      const key = await ensureDeviceKeyPublished(ctx, gen);
      if (!key || isStale(gen, ctx.accountId)) return;
      const [inboxResp, reqResp] = await Promise.all([
        api.listInbox({ box: "inbox", limit: 100 }),
        api.listInbox({ box: "requests", limit: 100 }),
      ]);
      if (isStale(gen, ctx.accountId)) return;
      const [inbox, requests] = await Promise.all([
        verifyAndOpenList(inboxResp.notifications, ctx, key, gen),
        verifyAndOpenList(reqResp.notifications, ctx, key, gen),
      ]);
      if (isStale(gen, ctx.accountId)) return;
      useNotifyStore.getState().setData({ inbox, requests, error: null });
    } catch (cause) {
      if (!isStale(gen, ctx.accountId)) {
        useNotifyStore
          .getState()
          .setData({ error: cause instanceof Error ? cause.message : "Failed to load notifications" });
      }
    } finally {
      if (!isStale(gen, ctx.accountId)) {
        useNotifyStore.getState().setLoading(false);
      }
    }
  }

  async function refreshSubscriptions(ctx: NotifyContextProvider): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    if (!useNotifyStore.getState().enabled) return;
    const resp = await api.listSubscriptions({ limit: 100 });
    if (isStale(gen, ctx.accountId)) return;
    useNotifyStore.getState().setData({ subscriptions: resp.subscriptions, error: null });
  }

  async function syncForAccount(ctx: NotifyContextProvider): Promise<void> {
    const gen = bindContext(ctx);
    const enabled = await checkCapabilities();
    if (!enabled || isStale(gen, ctx.accountId)) return;
    await Promise.all([refreshInbox(ctx), refreshSubscriptions(ctx).catch(() => {})]);
  }

  async function verifyDappFresh(dappId: string): Promise<VerifiedDapp | null> {
    if (!api) return null;
    const entry = await api.getDapp(dappId).catch(() => null);
    return verifyDappRegistry(entry, dappId, options.mirror);
  }

  async function allowDapp(ctx: NotifyContextProvider, dappId: string): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    await api.allowDapp(dappId);
    if (isStale(gen, ctx.accountId)) return;
    await Promise.all([refreshInbox(ctx), refreshSubscriptions(ctx).catch(() => {})]);
  }

  async function declineDapp(ctx: NotifyContextProvider, dappId: string): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    await api.unsubscribeDapp(dappId);
    if (isStale(gen, ctx.accountId)) return;
    await Promise.all([refreshInbox(ctx), refreshSubscriptions(ctx).catch(() => {})]);
  }

  async function muteDapp(ctx: NotifyContextProvider, dappId: string): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    await api.muteDapp(dappId);
    if (isStale(gen, ctx.accountId)) return;
    await Promise.all([refreshInbox(ctx), refreshSubscriptions(ctx).catch(() => {})]);
  }

  async function unsubscribeDapp(ctx: NotifyContextProvider, dappId: string): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    await api.unsubscribeDapp(dappId);
    if (isStale(gen, ctx.accountId)) return;
    await Promise.all([refreshInbox(ctx), refreshSubscriptions(ctx).catch(() => {})]);
  }

  async function ackNotification(
    ctx: NotifyContextProvider,
    dappId: string,
    notificationId: string,
  ): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    await api.ackNotifications([{ dappId, notificationId }]);
    if (isStale(gen, ctx.accountId)) return;
    const state = useNotifyStore.getState();
    useNotifyStore.getState().setData({
      inbox: state.inbox.map((item) =>
        item.dappId === dappId && item.notificationId === notificationId
          ? { ...item, acked: true }
          : item,
      ),
      requests: state.requests.map((item) =>
        item.dappId === dappId && item.notificationId === notificationId
          ? { ...item, acked: true }
          : item,
      ),
    });
  }

  async function deleteNotification(
    ctx: NotifyContextProvider,
    dappId: string,
    notificationId: string,
  ): Promise<void> {
    if (!api) return;
    const gen = bindContext(ctx);
    await api.deleteNotification(dappId, notificationId);
    if (isStale(gen, ctx.accountId)) return;
    const nowMs = Date.now();
    const seen = readSeenMap(ctx.accountId, nowMs);
    const key = seenKey(dappId, notificationId);
    seen[key] = {
      firstSeenAt: seen[key]?.firstSeenAt ?? nowMs,
      acceptedAt: seen[key]?.acceptedAt ?? "",
      deleted: true,
    };
    writeSeenMap(ctx.accountId, seen);
    const state = useNotifyStore.getState();
    useNotifyStore.getState().setData({
      inbox: state.inbox.filter(
        (item) => !(item.dappId === dappId && item.notificationId === notificationId),
      ),
      requests: state.requests.filter(
        (item) => !(item.dappId === dappId && item.notificationId === notificationId),
      ),
    });
  }

  function detach(nextAccountId: string | null = null): void {
    generation += 1;
    activeAccountId = nextAccountId;
    activeTokenGetter = () => null;
    activeTokenRefresher = undefined;
    keyPublishedFor = null;
    useNotifyStore.getState().reset(nextAccountId);
  }

  return {
    checkCapabilities,
    syncForAccount,
    refreshInbox,
    refreshSubscriptions,
    verifyDappFresh,
    allowDapp,
    declineDapp,
    muteDapp,
    unsubscribeDapp,
    ackNotification,
    deleteNotification,
    detach,
  };
}
