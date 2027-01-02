import {
  isValidAccount,
  isValidDappId,
  isValidDeviceId,
  isValidNotificationId,
  type NotifySenderClass,
} from "./notify-guards.js";

export type DappStatus = "pending" | "approved" | "rejected" | "suspended";
export type SubscriptionState = "none" | "request" | "allowed" | "muted" | "unsubscribed";
export type NotifyBox = "inbox" | "requests";

export interface DappRegistryEntry {
  dappId: string;
  name: string;
  account: string;
  domains: string[];
  status: DappStatus;
  senderClass: NotifySenderClass;
  signingKey: {
    keyId: string;
    publicKey: string;
    alg: "Ed25519";
  };
  registration: {
    text: string;
    walletSignature: string;
    walletKeyType: "ed25519" | "ecdsa";
    walletPublicKeyHex: string;
  };
  signingKeySignature: string;
  revision: number;
  approvedAt: string | null;
}

export interface NotifyDeviceKeyRecord {
  account: string;
  deviceId: string;
  publicKey: string;
  signature: string;
}

export interface NotifySubscription {
  dappId: string;
  state: SubscriptionState;
  updatedAt: string | null;
  dapp: DappRegistryEntry | null;
}

export interface SealedEnvelope {
  v: 1;
  deviceId: string;
  suite: string;
  signingKeyId: string;
  enc: string;
  ct: string;
}

export interface DeliveredNotification {
  type: "dapp_notification";
  box: NotifyBox;
  dappId: string;
  to: string;
  deviceId: string;
  notificationId: string;
  timestamp: string;
  acceptedAt: string;
  expiresAt: string;
  silent: boolean;
  acked: boolean;
  sealed: SealedEnvelope;
}

export interface NotifyCapabilities {
  notifyApi: boolean;
}

export interface NotifyApiClient {
  getCapabilities(): Promise<NotifyCapabilities>;
  getDapp(dappId: string): Promise<DappRegistryEntry | null>;
  getDeviceKey(): Promise<NotifyDeviceKeyRecord | null>;
  putDeviceKey(body: { publicKey: string; signature: string }): Promise<NotifyDeviceKeyRecord>;
  listSubscriptions(options?: { cursor?: string; limit?: number }): Promise<{
    subscriptions: NotifySubscription[];
    nextCursor: string | null;
  }>;
  getSubscription(dappId: string): Promise<NotifySubscription>;
  allowDapp(dappId: string): Promise<NotifySubscription>;
  muteDapp(dappId: string): Promise<NotifySubscription>;
  unsubscribeDapp(dappId: string): Promise<NotifySubscription>;
  listInbox(options: {
    box: NotifyBox;
    cursor?: string;
    limit?: number;
    unacked?: boolean;
  }): Promise<{
    notifications: DeliveredNotification[];
    nextCursor: string | null;
  }>;
  getNotification(dappId: string, notificationId: string): Promise<DeliveredNotification | null>;
  ackNotifications(
    notifications: Array<{ dappId: string; notificationId: string }>,
  ): Promise<{ acked: number }>;
  deleteNotification(dappId: string, notificationId: string): Promise<void>;
}

export class NotifyApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "NotifyApiError";
    this.status = status;
    this.code = code;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseDapp(value: unknown): DappRegistryEntry | null {
  if (!isObject(value)) return null;
  const signingKey = value.signingKey;
  const registration = value.registration;
  if (!isObject(signingKey) || !isObject(registration)) return null;
  const senderClass: NotifySenderClass =
    value.senderClass === "official" ? "official" : "standard";
  if (
    value.senderClass !== undefined &&
    value.senderClass !== "standard" &&
    value.senderClass !== "official"
  ) {
    return null;
  }
  if (
    !isValidDappId(value.dappId) ||
    typeof value.name !== "string" ||
    !isValidAccount(value.account) ||
    !Array.isArray(value.domains) ||
    !value.domains.every((d) => typeof d === "string") ||
    (value.status !== "pending" &&
      value.status !== "approved" &&
      value.status !== "rejected" &&
      value.status !== "suspended") ||
    typeof signingKey.keyId !== "string" ||
    typeof signingKey.publicKey !== "string" ||
    signingKey.alg !== "Ed25519" ||
    typeof registration.text !== "string" ||
    typeof registration.walletSignature !== "string" ||
    (registration.walletKeyType !== "ed25519" && registration.walletKeyType !== "ecdsa") ||
    typeof registration.walletPublicKeyHex !== "string" ||
    typeof value.signingKeySignature !== "string" ||
    typeof value.revision !== "number" ||
    !Number.isInteger(value.revision) ||
    value.revision < 1 ||
    (value.approvedAt !== null && typeof value.approvedAt !== "string")
  ) {
    return null;
  }
  return {
    dappId: value.dappId,
    name: value.name,
    account: value.account,
    domains: [...value.domains],
    status: value.status,
    senderClass,
    signingKey: {
      keyId: signingKey.keyId,
      publicKey: signingKey.publicKey,
      alg: "Ed25519",
    },
    registration: {
      text: registration.text,
      walletSignature: registration.walletSignature,
      walletKeyType: registration.walletKeyType,
      walletPublicKeyHex: registration.walletPublicKeyHex,
    },
    signingKeySignature: value.signingKeySignature,
    revision: value.revision,
    approvedAt: value.approvedAt,
  };
}

function parseSubscription(value: unknown): NotifySubscription | null {
  if (!isObject(value)) return null;
  const state = value.state;
  if (
    !isValidDappId(value.dappId) ||
    (state !== "none" &&
      state !== "request" &&
      state !== "allowed" &&
      state !== "muted" &&
      state !== "unsubscribed") ||
    (value.updatedAt !== null && typeof value.updatedAt !== "string")
  ) {
    return null;
  }
  const dapp = value.dapp === null ? null : parseDapp(value.dapp);
  if (value.dapp !== null && !dapp) return null;
  return {
    dappId: value.dappId,
    state,
    updatedAt: value.updatedAt,
    dapp,
  };
}

function parseDeliveredNotification(value: unknown): DeliveredNotification | null {
  if (!isObject(value) || !isObject(value.sealed)) return null;
  const sealed = value.sealed;
  if (
    value.type !== "dapp_notification" ||
    (value.box !== "inbox" && value.box !== "requests") ||
    !isValidDappId(value.dappId) ||
    !isValidAccount(value.to) ||
    !isValidDeviceId(value.deviceId) ||
    !isValidNotificationId(value.notificationId) ||
    typeof value.timestamp !== "string" ||
    typeof value.acceptedAt !== "string" ||
    typeof value.expiresAt !== "string" ||
    typeof value.silent !== "boolean" ||
    typeof value.acked !== "boolean" ||
    sealed.v !== 1 ||
    !isValidDeviceId(sealed.deviceId) ||
    typeof sealed.suite !== "string" ||
    typeof sealed.signingKeyId !== "string" ||
    typeof sealed.enc !== "string" ||
    typeof sealed.ct !== "string"
  ) {
    return null;
  }
  return {
    type: "dapp_notification",
    box: value.box,
    dappId: value.dappId,
    to: value.to,
    deviceId: value.deviceId,
    notificationId: value.notificationId,
    timestamp: value.timestamp,
    acceptedAt: value.acceptedAt,
    expiresAt: value.expiresAt,
    silent: value.silent,
    acked: value.acked,
    sealed: {
      v: 1,
      deviceId: sealed.deviceId,
      suite: sealed.suite,
      signingKeyId: sealed.signingKeyId,
      enc: sealed.enc,
      ct: sealed.ct,
    },
  };
}

function parseDeviceKeyRecord(value: unknown): NotifyDeviceKeyRecord | null {
  if (
    !isObject(value) ||
    !isValidAccount(value.account) ||
    !isValidDeviceId(value.deviceId) ||
    typeof value.publicKey !== "string" ||
    typeof value.signature !== "string"
  ) {
    return null;
  }
  return {
    account: value.account,
    deviceId: value.deviceId,
    publicKey: value.publicKey,
    signature: value.signature,
  };
}

export function createNotifyApiClient(options: {
  baseUrl: string;
  getAccessToken: () => string | null;
  refreshAccessToken?: () => Promise<string | null>;
  onNotFound?: () => void;
  fetch?: typeof fetch;
}): NotifyApiClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? fetch;

  async function requestJson(
    method: string,
    path: string,
    opts?: { auth?: boolean; body?: unknown; allow404?: boolean },
  ): Promise<unknown> {
    const auth = opts?.auth ?? true;
    const run = async (token: string | null) => {
      const headers: Record<string, string> = {};
      if (auth && token) headers.Authorization = `Bearer ${token}`;
      if (opts?.body !== undefined) headers["Content-Type"] = "application/json";
      return fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    };

    let response = await run(auth ? options.getAccessToken() : null);
    if (auth && response.status === 401 && options.refreshAccessToken) {
      const nextToken = await options.refreshAccessToken();
      if (nextToken) {
        response = await run(nextToken);
      }
    }

    if (response.status === 204) return undefined;
    if (response.status === 404) {
      if (path !== "/v1/capabilities" && path !== "/v1/notify/devices/current/key") {
        options.onNotFound?.();
      }
      if (opts?.allow404) return null;
    }

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const errObj = isObject(payload) && isObject(payload.error) ? payload.error : null;
      const code = typeof errObj?.code === "string" ? errObj.code : "HTTP_ERROR";
      const message =
        typeof errObj?.message === "string" ? errObj.message : `HTTP ${response.status}`;
      throw new NotifyApiError(response.status, code, message);
    }
    return payload;
  }

  return {
    async getCapabilities() {
      try {
        const data = await requestJson("GET", "/v1/capabilities", { auth: false, allow404: true });
        if (isObject(data) && typeof data.notifyApi === "boolean") {
          return { notifyApi: data.notifyApi };
        }
        return { notifyApi: false };
      } catch {
        return { notifyApi: false };
      }
    },

    async getDapp(dappId) {
      if (!isValidDappId(dappId)) return null;
      const data = await requestJson("GET", `/v1/notify/dapps/${encodeURIComponent(dappId)}`, {
        auth: false,
        allow404: true,
      });
      if (data === null) return null;
      return parseDapp(data);
    },

    async getDeviceKey() {
      const data = await requestJson("GET", "/v1/notify/devices/current/key", { allow404: true });
      if (data === null) return null;
      return parseDeviceKeyRecord(data);
    },

    async putDeviceKey(body) {
      const data = await requestJson("PUT", "/v1/notify/devices/current/key", { body });
      const parsed = parseDeviceKeyRecord(data);
      if (!parsed) {
        throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed device key response");
      }
      return parsed;
    },

    async listSubscriptions(opts) {
      const params = new URLSearchParams();
      if (opts?.cursor) params.set("cursor", opts.cursor);
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      const qs = params.toString();
      const data = await requestJson("GET", `/v1/notify/subscriptions${qs ? `?${qs}` : ""}`);
      if (!isObject(data) || !Array.isArray(data.subscriptions)) {
        throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed subscriptions response");
      }
      const subscriptions = data.subscriptions
        .map(parseSubscription)
        .filter((item): item is NotifySubscription => item !== null);
      const nextCursor = typeof data.nextCursor === "string" ? data.nextCursor : null;
      return { subscriptions, nextCursor };
    },

    async getSubscription(dappId) {
      const data = await requestJson("GET", `/v1/notify/subscriptions/${encodeURIComponent(dappId)}`);
      const parsed = parseSubscription(data);
      if (!parsed) throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed subscription");
      return parsed;
    },

    async allowDapp(dappId) {
      const data = await requestJson(
        "PUT",
        `/v1/notify/subscriptions/${encodeURIComponent(dappId)}/allow`,
        { body: {} },
      );
      const parsed = parseSubscription(data);
      if (!parsed) throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed subscription");
      return parsed;
    },

    async muteDapp(dappId) {
      const data = await requestJson(
        "PUT",
        `/v1/notify/subscriptions/${encodeURIComponent(dappId)}/mute`,
        { body: {} },
      );
      const parsed = parseSubscription(data);
      if (!parsed) throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed subscription");
      return parsed;
    },

    async unsubscribeDapp(dappId) {
      const data = await requestJson(
        "DELETE",
        `/v1/notify/subscriptions/${encodeURIComponent(dappId)}`,
      );
      const parsed = parseSubscription(data);
      if (!parsed) throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed subscription");
      return parsed;
    },

    async listInbox(opts) {
      const params = new URLSearchParams();
      params.set("box", opts.box);
      if (opts.cursor) params.set("cursor", opts.cursor);
      if (opts.limit !== undefined) params.set("limit", String(opts.limit));
      if (opts.unacked !== undefined) params.set("unacked", opts.unacked ? "true" : "false");
      const data = await requestJson("GET", `/v1/notify/inbox?${params.toString()}`);
      if (!isObject(data) || !Array.isArray(data.notifications)) {
        throw new NotifyApiError(500, "INVALID_RESPONSE", "Malformed inbox response");
      }
      const notifications = data.notifications
        .map(parseDeliveredNotification)
        .filter((item): item is DeliveredNotification => item !== null);
      const nextCursor = typeof data.nextCursor === "string" ? data.nextCursor : null;
      return { notifications, nextCursor };
    },

    async getNotification(dappId, notificationId) {
      const data = await requestJson(
        "GET",
        `/v1/notify/inbox/${encodeURIComponent(dappId)}/${encodeURIComponent(notificationId)}`,
        { allow404: true },
      );
      if (data === null) return null;
      return parseDeliveredNotification(data);
    },

    async ackNotifications(notifications) {
      if (notifications.length === 0) return { acked: 0 };
      const data = await requestJson("POST", "/v1/notify/ack", { body: { notifications } });
      const acked = isObject(data) && typeof data.acked === "number" ? data.acked : 0;
      return { acked };
    },

    async deleteNotification(dappId, notificationId) {
      await requestJson(
        "DELETE",
        `/v1/notify/inbox/${encodeURIComponent(dappId)}/${encodeURIComponent(notificationId)}`,
      );
    },
  };
}
