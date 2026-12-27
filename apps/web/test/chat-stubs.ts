import type { ChatService } from "../src/lib/chat-service.js";

export function chatMethodStubs(): Pick<
  ChatService,
  | "openSelf"
  | "lookupWallet"
  | "apiConfigured"
  | "relayNotice"
  | "lookupInviteRemote"
  | "disconnect"
  | "onRealtime"
  | "watchedTopics"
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
    watchedTopics() {
      return [];
    },
  };
}
