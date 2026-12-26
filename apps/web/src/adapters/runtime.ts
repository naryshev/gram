import { createWalletConnectConnector } from "./wallet-connect.js";
import type { WalletConnector } from "./interfaces.js";
import { createChatService, type ChatService } from "../lib/chat-service.js";
import { directoryTopicId, reownProjectId } from "../lib/config.js";
import { createMirrorClient, type MirrorClient } from "../lib/mirror.js";
import { defaultProfileProviders, type WalletProfileProvider } from "../lib/profile.js";

export interface AppRuntime {
  projectId: string | null;
  directoryTopic: string | null;
  connector: WalletConnector;
  mirror: MirrorClient;
  chat: ChatService;
  profileProviders: WalletProfileProvider[];
}

export function createLiveRuntime(): AppRuntime {
  const mirror = createMirrorClient();
  return {
    projectId: reownProjectId(),
    directoryTopic: directoryTopicId(),
    connector: createWalletConnectConnector(),
    mirror,
    chat: createChatService(mirror),
    profileProviders: defaultProfileProviders(),
  };
}
