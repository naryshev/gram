import type { WebSocket } from "ws";
import { ErrorCode, type WsDirEvent, type WsMsgEvent } from "@gram/api-client";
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
}

export class WsHub {
  private readonly clients = new Set<Client>();
  private readonly maxSocketsPerDevice: number;
  private readonly maxTopicsPerSocket: number;

  constructor(options?: WsHubOptions) {
    this.maxSocketsPerDevice = options?.maxSocketsPerDevice ?? DEFAULT_MAX_SOCKETS_PER_DEVICE;
    this.maxTopicsPerSocket = options?.maxTopicsPerSocket ?? DEFAULT_MAX_TOPICS_PER_SOCKET;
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
      this.clients.delete(client);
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
    for (const topic of topics) client.topics.add(topic);
  }

  disconnectDevice(account: string, deviceId: string): void {
    for (const client of this.clients) {
      if (client.account === account && client.deviceId === deviceId) {
        client.topics.clear();
        client.socket.close(4401, "device revoked");
        this.clients.delete(client);
      }
    }
  }

  unsubscribeAccount(account: string, topicId: string): void {
    for (const client of this.clients) {
      if (client.account === account) client.topics.delete(topicId);
    }
  }

  publishMsg(event: WsMsgEvent): void {
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.topics.has(event.topicId) && client.socket.readyState === 1) {
        client.socket.send(payload);
      }
    }
  }

  publishDir(event: WsDirEvent): void {
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.socket.readyState === 1) client.socket.send(payload);
    }
  }
}
