import type { AppRuntime } from "../src/adapters/runtime.js";
import type { ChatBubble, ChatService } from "../src/lib/chat-service.js";
import { MISSING_BLOB_STORE_NOTICE } from "../src/lib/config.js";
import { chatMethodStubs } from "./chat-stubs.js";

export function composerRuntime(options: {
  kind?: "dm" | "group" | "channel";
  blobConfigured?: boolean;
  sendAttachment?: AppRuntime["chat"]["sendAttachment"];
  downloadAttachment?: AppRuntime["chat"]["downloadAttachment"];
  sendHbar?: AppRuntime["chat"]["sendHbar"];
  sendText?: AppRuntime["chat"]["sendText"];
  sendGroupText?: AppRuntime["chat"]["sendGroupText"];
  tinybars?: bigint;
} = {}): AppRuntime {
  const kind = options.kind ?? "dm";
  const group = {
    id: "group-1",
    name: kind === "channel" ? "#general" : "Crew",
    topicId: "0.0.8002",
    owner: "0.0.1234",
    members: ["0.0.1234", "0.0.5678"],
    kind: kind === "channel" ? ("channel" as const) : ("group" as const),
    serverId: kind === "channel" ? "server-1" : undefined,
    channelId: kind === "channel" ? "channel-1" : undefined,
  };
  const groupTwo = {
    id: "group-2",
    name: kind === "channel" ? "#random" : "Other crew",
    topicId: "0.0.8003",
    owner: "0.0.1234",
    members: ["0.0.1234", "0.0.5678"],
    kind: kind === "channel" ? ("channel" as const) : ("group" as const),
    serverId: kind === "channel" ? "server-1" : undefined,
    channelId: kind === "channel" ? "channel-2" : undefined,
  };
  const server = {
    id: "server-1",
    name: "Hangout",
    owner: "0.0.1234",
    admins: ["0.0.1234"],
    members: ["0.0.1234"],
    pending: [],
    channels: [
      { id: "channel-1", name: "general", groupId: "group-1" },
      { id: "channel-2", name: "random", groupId: "group-2" },
    ],
  };
  const blobConfigured = options.blobConfigured ?? true;
  return {
    projectId: "test",
    directoryTopic: "0.0.77",
    apiUrl: null,
    blobEndpoint: blobConfigured ? "https://blobs.example" : null,
    connector: {
      async connect() {
        throw new Error("unused");
      },
      async restore() {
        return null;
      },
    },
    mirror: {
      async getAccount(accountId: string) {
        return {
          accountId,
          tinybars: options.tinybars ?? 2_500_000_000n,
          hbar: "25",
          keyType: "ED25519" as const,
          keyHex: "11".repeat(32),
        };
      },
      async getMessages() {
        return [];
      },
      async getTransaction() {
        return null;
      },
    },
    blobs: {
      configured: blobConfigured,
      async uploadAttachment() {
        throw new Error(blobConfigured ? "unused" : MISSING_BLOB_STORE_NOTICE);
      },
      async downloadAttachment() {
        throw new Error(blobConfigured ? "unused" : MISSING_BLOB_STORE_NOTICE);
      },
    },
    chat: {
      ...chatMethodStubs(),
      async ensureReady() {},
      async openPeer(peer: string) {
        return { topicId: "0.0.8001", status: `Opened a mainnet thread with ${peer}.` };
      },
      async loadThread() {
        return [];
      },
      async sendText(peer: string, text: string) {
        if (options.sendText) return options.sendText(peer, text);
      },
      async sendHbar(_peer: string, tinybars: bigint) {
        if (options.sendHbar) return options.sendHbar(_peer, tinybars);
        return { transactionId: "0.0.1@1.0", tinybars };
      },
      async announcePayment() {},
      async pollInbox() {
        return [];
      },
      async listDevices() {
        return [];
      },
      currentDeviceId() {
        return "139e3940e64b5491";
      },
      async revokeDevice() {},
      listGroups() {
        return kind === "dm" ? [] : [group, groupTwo];
      },
      async createGroup() {
        return group;
      },
      async addGroupMembers() {
        return group;
      },
      async removeGroupMember() {
        return group;
      },
      async leaveGroup() {},
      async loadGroupThread() {
        return [];
      },
      async sendGroupText(groupId: string, text: string) {
        if (options.sendGroupText) return options.sendGroupText(groupId, text);
      },
      async sendAttachment(
        target: Parameters<ChatService["sendAttachment"]>[0],
        file: File,
        onProgress?: (ratio: number) => void,
      ) {
        if (options.sendAttachment) return options.sendAttachment(target, file, onProgress);
        const bubble: ChatBubble = {
          from: "0.0.1234",
          attachment: {
            v: 1,
            t: "attach",
            id: "att-1",
            blob: "abcdefghijklmnopqrstuv",
            key: "aa",
            nonce: "bb",
            ct_sha256: "cc",
            size: file.size,
            mime: file.type || "application/octet-stream",
            name: file.name,
          },
        };
        return bubble;
      },
      async downloadAttachment(
        desc: Parameters<ChatService["downloadAttachment"]>[0],
        onProgress?: (ratio: number) => void,
      ) {
        if (options.downloadAttachment) return options.downloadAttachment(desc, onProgress);
        return new Uint8Array([1, 2, 3, 4]);
      },
      blobStoreConfigured() {
        return blobConfigured;
      },
      listServers() {
        return kind === "channel" ? [server] : [];
      },
      async createServer() {
        return server;
      },
      async createChannel() {
        return server;
      },
      async createInvite() {
        throw new Error("unused");
      },
      lookupInvite() {
        return null;
      },
      async redeemInvite() {
        return { status: "unknown" as const, server: null };
      },
      async approvePending() {
        return server;
      },
    },
    profileProviders: [],
  } as unknown as AppRuntime;
}
