import type { ChatService } from "../src/lib/chat-service.js";
import { EMPTY_FRIEND_REQUESTS } from "../src/lib/friends.js";

export function chatMethodStubs(): Pick<
  ChatService,
  | "openSelf"
  | "lookupWallet"
  | "apiConfigured"
  | "relayNotice"
  | "lookupInviteRemote"
  | "disconnect"
  | "onRealtime"
  | "onGroups"
  | "onThreadPeers"
  | "cachedThreadBubbles"
  | "refreshAll"
  | "watchedTopics"
  | "getFriendRequests"
  | "onFriendRequests"
  | "listFriendRequests"
  | "refreshFriendRequests"
  | "sendFriendRequest"
  | "acceptFriendRequest"
  | "declineFriendRequest"
  | "removeFriend"
> {
  return {
    async openSelf() {
      return { topicId: "0.0.8000", status: "Saved Notes ready." };
    },
    async lookupWallet(raw: string) {
      return {
        accountId: raw,
        found: true,
        tinybars: 1n,
        hbar: "0",
        keyType: "ED25519",
        gramDeviceActive: true,
        inboxTopic: "0.0.89",
        status: `${raw} has an active Gram device.`,
      };
    },
    apiConfigured() {
      return false;
    },
    relayNotice() {
      return null;
    },
    async lookupInviteRemote() {
      return null;
    },
    disconnect() {},
    onRealtime() {
      return () => {};
    },
    onGroups() {
      return () => {};
    },
    onThreadPeers() {
      return () => {};
    },
    cachedThreadBubbles() {
      return {};
    },
    async refreshAll() {},
    watchedTopics() {
      return [];
    },
    getFriendRequests() {
      return EMPTY_FRIEND_REQUESTS;
    },
    onFriendRequests() {
      return () => {};
    },
    async listFriendRequests() {
      return EMPTY_FRIEND_REQUESTS;
    },
    async refreshFriendRequests() {
      return EMPTY_FRIEND_REQUESTS;
    },
    async sendFriendRequest() {
      throw new Error("Gram API not configured in test stub.");
    },
    async acceptFriendRequest() {
      throw new Error("Gram API not configured in test stub.");
    },
    async declineFriendRequest() {
      throw new Error("Gram API not configured in test stub.");
    },
    async removeFriend() {},
  };
}
