import { createWalletConnectConnector } from "./wallet-connect.js";
import type { WalletConnector, WalletSession } from "./interfaces.js";
import { createChatService, type ChatService } from "../lib/chat-service.js";
import { blobStoreEndpoint, directoryTopicId, reownProjectId } from "../lib/config.js";
import { indexedDbKeyStore } from "../lib/keystore-idb.js";
import { createMirrorClient, type MirrorClient } from "../lib/mirror.js";
import { defaultProfileProviders, type WalletProfileProvider } from "../lib/profile.js";
import { setServerStoragePrefix } from "../lib/servers.js";
import {
  clearSimulatedLedgerMemory,
  createBrowserFakeLedger,
  type BrowserFakeLedger,
} from "../lib/simulated-ledger.js";
import { clearGramLocalData } from "../lib/keystore-idb.js";
import {
  createSimulatedWalletConnector,
  isSimulatedSession,
  type SimulatedWalletConnector,
} from "./simulated-wallet.js";
import {
  createHttpBlobStore,
  createPrefixedLocalBlobStore,
  createUnconfiguredBlobStore,
  type BlobStore,
} from "./blob-store.js";

export type RuntimeMode = "live" | "simulated";

export interface AppRuntime {
  projectId: string | null;
  directoryTopic: string | null;
  blobEndpoint: string | null;
  connector: WalletConnector;
  simulatedConnector?: SimulatedWalletConnector;
  mirror: MirrorClient;
  chat: ChatService;
  blobs: BlobStore;
  profileProviders: WalletProfileProvider[];
  mode?: RuntimeMode;
  activateLive?(): void;
  activateSimulated?(): Promise<void>;
  restoreSession?(): Promise<WalletSession | null>;
  clearLocalData?(): Promise<void>;
}

export function createLiveRuntime(): AppRuntime {
  const liveMirror = createMirrorClient();
  const blobEndpoint = blobStoreEndpoint();
  const liveBlobs = blobEndpoint ? createHttpBlobStore(blobEndpoint) : createUnconfiguredBlobStore();
  const liveChat = createChatService(liveMirror, directoryTopicId(), indexedDbKeyStore, liveBlobs);
  const liveConnector = createWalletConnectConnector();
  const ledger: BrowserFakeLedger = createBrowserFakeLedger();
  const simulatedConnector = createSimulatedWalletConnector(ledger);
  const simulatedBlobs = createPrefixedLocalBlobStore("sim:");
  let simulatedChat: ChatService | null = null;

  function activateLive() {
    setServerStoragePrefix("");
    runtime.mode = "live";
    runtime.mirror = liveMirror;
    runtime.chat = liveChat;
    runtime.blobs = liveBlobs;
    runtime.directoryTopic = directoryTopicId();
    runtime.profileProviders = defaultProfileProviders();
  }

  async function activateSimulated() {
    await ledger.ensureReady();
    simulatedChat ??= createChatService(
      ledger.mirror,
      ledger.directoryTopic(),
      (name) => indexedDbKeyStore(`sim:${name}`),
      simulatedBlobs,
      "sim:",
    );
    setServerStoragePrefix("sim:");
    runtime.mode = "simulated";
    runtime.mirror = ledger.mirror;
    runtime.chat = simulatedChat;
    runtime.blobs = simulatedBlobs;
    runtime.directoryTopic = ledger.directoryTopic();
    runtime.profileProviders = [];
  }

  const runtime: AppRuntime = {
    projectId: reownProjectId(),
    directoryTopic: directoryTopicId(),
    blobEndpoint,
    connector: liveConnector,
    simulatedConnector,
    mirror: liveMirror,
    chat: liveChat,
    blobs: liveBlobs,
    profileProviders: defaultProfileProviders(),
    mode: "live",
    activateLive,
    activateSimulated,
    async restoreSession() {
      const simulated = await simulatedConnector.restore();
      if (simulated) {
        await activateSimulated();
        return simulated;
      }
      activateLive();
      return liveConnector.restore();
    },
    async clearLocalData() {
      await clearGramLocalData();
      clearSimulatedLedgerMemory();
      simulatedChat = null;
      activateLive();
    },
  };

  ledger.subscribe(() => {
    void ledger.reload();
  });

  return runtime;
}

export { isSimulatedSession };
