import type { WebSocket } from "ws";
import type { WsDirEvent, WsMsgEvent } from "@gram/api-client";

interface Client {
  socket: WebSocket;
  account: string;
  deviceId: string;
  topics: Set<string>;
}

export class WsHub {
  private readonly clients = new Set<Client>();

  add(socket: WebSocket, account: string, deviceId: string): Client {
    const client: Client = { socket, account, deviceId, topics: new Set() };
    this.clients.add(client);
    socket.on("close", () => {
      this.clients.delete(client);
    });
    return client;
  }

  subscribe(client: Client, topics: readonly string[]): void {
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
