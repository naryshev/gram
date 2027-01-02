import type { WebSocket } from "ws";
import {
  ErrorCode,
  type WsDirEvent,
  type WsMsgEvent,
  type WsReceiptEvent,
  type WsConversationDetachedEvent,
  type WsChatStateEvent,
  type WsNotifyEvent,
} from "@gram/api-client";
import { HttpError } from "../errors.js";

export const DEFAULT_MAX_SOCKETS_PER_DEVICE = 5;
export const DEFAULT_MAX_TOPICS_PER_SOCKET = 200;

export interface WsHubOptions {
  maxSocketsPerDevice?: number;
  maxTopicsPerSocket?: number;
}

export interface Client {
  socket: WebSocket;
  account: string;
  deviceId: string;
  topics: Set<string>;
  /** Undefined until loaded; seen information is withheld unless explicitly true. */
  readReceipts?: boolean;
}

export class WsHub {
  private readonly clients = new Set<Client>();
  private readonly topicSubscribers = new Map<string, Set<Client>>();
  private privacyRevision = 0;
  private revocationRevision = 0;
  private readonly maxSocketsPerDevice: number;
  private readonly maxTopicsPerSocket: number;

  constructor(options?: WsHubOptions) {
    this.maxSocketsPerDevice = options?.maxSocketsPerDevice ?? DEFAULT_MAX_SOCKETS_PER_DEVICE;
    this.maxTopicsPerSocket = options?.maxTopicsPerSocket ?? DEFAULT_MAX_TOPICS_PER_SOCKET;
  }

  private removeClient(client: Client): void {
    this.clients.delete(client);
    for (const topic of client.topics) {
      const subs = this.topicSubscribers.get(topic);
      if (subs) {
        subs.delete(client);
        if (subs.size === 0) this.topicSubscribers.delete(topic);
      }
    }
    client.topics.clear();
  }

  deviceSocketCount(account: string, deviceId: string): number {
    let count = 0;
    for (const client of this.clients) {
      if (client.account === account && client.deviceId === deviceId) {
        count += 1;
      }
    }
    return count;
  }

  add(socket: WebSocket, account: string, deviceId: string): Client {
    if (this.deviceSocketCount(account, deviceId) >= this.maxSocketsPerDevice) {
      throw new HttpError(429, ErrorCode.RATE_LIMITED, "too many concurrent websocket connections");
    }
    const client: Client = { socket, account, deviceId, topics: new Set() };
    this.clients.add(client);
    socket.on("close", () => {
      this.removeClient(client);
    });
    return client;
  }

  subscribe(client: Client, topics: readonly string[]): void {
    let additions = 0;
    for (const topic of topics) {
      if (!client.topics.has(topic)) additions += 1;
    }
    if (client.topics.size + additions > this.maxTopicsPerSocket) {
      throw new HttpError(400, ErrorCode.RATE_LIMITED, "topic subscription limit exceeded");
    }
    for (const topic of topics) {
      client.topics.add(topic);
      let subs = this.topicSubscribers.get(topic);
      if (!subs) {
        subs = new Set();
        this.topicSubscribers.set(topic, subs);
      }
      subs.add(client);
    }
  }

  disconnectDevice(account: string, deviceId: string): void {
    for (const client of [...this.clients]) {
      if (client.account === account && client.deviceId === deviceId) {
        this.removeClient(client);
        client.socket.close(4401, "device revoked");
      }
    }
  }

  get privacyVersion(): number {
    return this.privacyRevision;
  }

  get revocationVersion(): number {
    return this.revocationRevision;
  }

  setAccountReadReceipts(account: string, enabled: boolean): void {
    this.privacyRevision += 1;
    for (const client of this.clients) {
      if (client.account === account) client.readReceipts = enabled;
    }
  }

  unsubscribeAccount(account: string, topicId: string): void {
    this.revocationRevision += 1;
    const subs = this.topicSubscribers.get(topicId);
    if (!subs) return;
    for (const client of [...subs]) {
      if (client.account === account) {
        client.topics.delete(topicId);
        subs.delete(client);
      }
    }
    if (subs.size === 0) this.topicSubscribers.delete(topicId);
  }

  publishMsg(event: WsMsgEvent): number {
    const subs = this.topicSubscribers.get(event.topicId);
    if (!subs || subs.size === 0) return 0;
    const payload = JSON.stringify(event);
    let sent = 0;
    for (const client of subs) {
      if (client.socket.readyState === 1) {
        client.socket.send(payload);
        sent += 1;
      }
    }
    return sent;
  }

  removeClientSubscription(client: Client, topicId: string): void {
    client.topics.delete(topicId);
    const subs = this.topicSubscribers.get(topicId);
    if (subs) {
      subs.delete(client);
      if (subs.size === 0) this.topicSubscribers.delete(topicId);
    }
  }

  publishReceipt(event: WsReceiptEvent): number {
    const subs = this.topicSubscribers.get(event.topicId);
    if (!subs || subs.size === 0) return 0;
    const updatedAt = new Date(
      Math.floor(new Date(event.updatedAt).getTime() / 60_000) * 60_000,
    ).toISOString();
    let authorDisabled = false;
    for (const client of this.clients) {
      if (client.account === event.account && client.readReceipts === false) {
        authorDisabled = true;
        break;
      }
    }
    const { opaqueMarker, ...rest } = event;
    const hidden = JSON.stringify({ ...rest, seenSeq: null, updatedAt });
    const visible = authorDisabled
      ? hidden
      : JSON.stringify({
          ...rest,
          ...(opaqueMarker !== undefined ? { opaqueMarker } : {}),
          updatedAt,
        });
    let sent = 0;
    for (const client of subs) {
      if (client.socket.readyState === 1) {
        client.socket.send(client.readReceipts === true ? visible : hidden);
        sent += 1;
      }
    }
    return sent;
  }

  publishConversationDetached(
    event: WsConversationDetachedEvent,
    groupMembers: ReadonlySet<string>,
    announcements: ReadonlyArray<{ topicId: string; members: ReadonlySet<string> }>,
  ): number {
    const recipients = new Map<Client, boolean>();
    for (const client of this.topicSubscribers.get(event.topicId ?? "") ?? []) {
      if (groupMembers.has(client.account)) recipients.set(client, true);
    }
    for (const announcement of announcements) {
      for (const client of this.topicSubscribers.get(announcement.topicId) ?? []) {
        if (announcement.members.has(client.account) && !recipients.has(client)) {
          recipients.set(client, groupMembers.has(client.account));
        }
      }
    }
    const full = JSON.stringify(event);
    const redacted = JSON.stringify({ ...event, topicId: null });
    let sent = 0;
    for (const [client, isGroupMember] of recipients) {
      if (client.socket.readyState === 1) {
        client.socket.send(isGroupMember ? full : redacted);
        sent += 1;
      }
    }
    return sent;
  }

  topicClients(topicId: string): Client[] {
    return [...(this.topicSubscribers.get(topicId) ?? [])].filter(
      (client) => this.topicSubscribers.get(topicId)?.has(client) && client.socket.readyState === 1,
    );
  }

  /** Deliver an account-scoped event only to sockets authenticated as that account. */
  publishAccountEvent(account: string, event: WsChatStateEvent | WsNotifyEvent): number {
    const payload = JSON.stringify(event);
    let sent = 0;
    for (const client of this.clients) {
      if (client.account === account && client.socket.readyState === 1) {
        client.socket.send(payload);
        sent += 1;
      }
    }
    return sent;
  }

  publishDir(event: WsDirEvent): void {
    if (this.clients.size === 0) return;
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.socket.readyState === 1) client.socket.send(payload);
    }
  }
}
