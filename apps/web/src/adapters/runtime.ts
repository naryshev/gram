import { createWalletConnectConnector } from "./wallet-connect.js";
import type { WalletConnector } from "./interfaces.js";
import { createChatService, type ChatService } from "../lib/chat-service.js";
import { blobStoreEndpoint, directoryTopicId, reownProjectId } from "../lib/config.js";
import { indexedDbKeyStore } from "../lib/keystore-idb.js";
import { createMirrorClient, type MirrorClient } from "../lib/mirror.js";
import { defaultProfileProviders, type WalletProfileProvider } from "../lib/profile.js";
import { clearGramLocalData } from "../lib/keystore-idb.js";
import {
  createHttpBlobStore,
  createUnconfiguredBlobStore,
  type BlobStore,
} from "./blob-store.js";

export interface AppRuntime {
  projectId: string | null;
  directoryTopic: string | null;
  blobEndpoint: string | null;
  connector: WalletConnector;
  mirror: MirrorClient;
  chat: ChatService;
  blobs: BlobStore;
  profileProviders: WalletProfileProvider[];
  clearLocalData?(): Promise<void>;
}

export function createLiveRuntime(): AppRuntime {
  const blobEndpoint = blobStoreEndpoint();
  const blobs = blobEndpoint ? createHttpBlobStore(blobEndpoint) : createUnconfiguredBlobStore();
  const mirror = createMirrorClient();
  return {
    projectId: reownProjectId(),
    directoryTopic: directoryTopicId(),
    blobEndpoint,
    connector: createWalletConnectConnector(),
    mirror,
    chat: createChatService(mirror, directoryTopicId(), indexedDbKeyStore, blobs),
    blobs,
    profileProviders: defaultProfileProviders(),
    async clearLocalData() {
      await clearGramLocalData();
    },
  };
}
