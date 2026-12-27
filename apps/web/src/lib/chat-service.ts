import { EnvelopeKind, decodeEnvelope, type AccountId } from "@gram/protocol";
import {
  exportWrappedState,
  importWrappedState,
  type KeyStore,
} from "@gram/crypto";
import type { ClientState } from "ts-mls";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import { isHederaWalletSession } from "../adapters/hedera-session.js";
import type { WalletSession } from "../adapters/interfaces.js";
import { parseAccountId } from "./account.js";
import {
  decodeAppMessage,
  encodeAttachMessage,
  encodePaymentMessage,
  encodeTextMessage,
} from "./app-message.js";
import {
  assertAttachmentPlaintextSize,
  attachmentDescriptor,
  decryptAttachmentBytes,
  encryptAttachmentBytes,
  type AttachDesc,
} from "./attachments.js";
import {
  createUnconfiguredBlobStore,
  type BlobStore,
} from "../adapters/blob-store.js";
import {
  blobStoreEndpoint,
  DEVICE_LIMIT_NOTICE,
  directoryTopicId,
  MISSING_BLOB_STORE_NOTICE,
  MISSING_DIRECTORY_NOTICE,
} from "./config.js";
import { createHttpBlobStore } from "../adapters/blob-store.js";
import {
  activeBindingsForAccount,
  deviceRows,
  wouldExceedDeviceCap,
  type DeviceRow,
} from "./devices.js";
import {
  canAddMembers,
  GROUP_CAP_MESSAGE,
  newConversationId,
  parseMemberAccounts,
  type GroupRecord,
} from "./groups.js";
import {
  addChannelRecord,
  approvePendingMember,
  createInviteRecord,
  createServerRecord,
  getServer,
  inviteUrl,
  isServerAdmin,
  listServers,
  lookupInvite,
  redeemInviteRecord,
  setServerStoragePrefix,
  upsertServer,
  type InviteRecord,
  type ServerRecord,
} from "./servers.js";
import {
  applyDirectoryMessage,
  latestBinding,
  publishKeyBinding,
  publishKeyRevoke,
  type VerifiedBinding,
} from "./directory.js";
import { formatTinybars } from "./hbar.js";
import { createDevice, loadDevice, saveDevice } from "./device-keys.js";
import {
  createTopic,
  paymentMatchesTransfer,
  receiptPredatesThread,
  submitTopicMessage,
  transferHbar,
} from "./hcs.js";
import { indexedDbKeyStore } from "./keystore-idb.js";
import { createMirrorClient, paymentRedemptionKey, type MirrorClient } from "./mirror.js";
import {
  accountsFromState,
  createMlsEngine,
  decodeKeyPackageBytes,
  frameWelcomeForTopic,
  peerAccountFromState,
  type MlsEngine,
} from "./mls-chat.js";
import type { DeviceMaterial } from "@gram/crypto";

export interface ChatBubble {
  from: AccountId;
  text?: string;
  amount?: string;
  consensusTimestamp?: string;
  attachment?: AttachDesc;
}

export interface ChatService {
  ensureReady(session: WalletSession): Promise<void>;
  openPeer(peer: AccountId): Promise<{ topicId: string | null; status: string }>;
  loadThread(peer: AccountId): Promise<ChatBubble[]>;
  sendText(peer: AccountId, text: string): Promise<void>;
  sendHbar(peer: AccountId, tinybars: bigint): Promise<{ transactionId: string; tinybars: bigint }>;
  announcePayment(peer: AccountId, transactionId: string, tinybars: bigint): Promise<void>;
  pollInbox(): Promise<AccountId[]>;
  listDevices(): Promise<DeviceRow[]>;
  currentDeviceId(): string | null;
  revokeDevice(deviceId: string): Promise<void>;
  listGroups(): GroupRecord[];
  createGroup(name: string, members: string[]): Promise<GroupRecord>;
  addGroupMembers(groupId: string, members: string[]): Promise<GroupRecord>;
  removeGroupMember(groupId: string, account: string): Promise<GroupRecord>;
  leaveGroup(groupId: string): Promise<void>;
  loadGroupThread(groupId: string): Promise<ChatBubble[]>;
  sendGroupText(groupId: string, text: string): Promise<void>;
  sendAttachment(target: { kind: "dm"; peer: AccountId } | { kind: "group"; groupId: string }, file: File, onProgress?: (ratio: number) => void): Promise<ChatBubble>;
  downloadAttachment(desc: AttachDesc, onProgress?: (ratio: number) => void): Promise<Uint8Array>;
  blobStoreConfigured(): boolean;
  listServers(): ServerRecord[];
  createServer(name: string): Promise<ServerRecord>;
  createChannel(serverId: string, name: string): Promise<ServerRecord>;
  createInvite(serverId: string): Promise<{ invite: InviteRecord; url: string }>;
  lookupInvite(code: string): InviteRecord | null;
  redeemInvite(code: string): Promise<{
    status: "pending" | "member" | "unknown" | "expired" | "invalid";
    server: ServerRecord | null;
  }>;
  approvePending(serverId: string, account: string): Promise<ServerRecord>;
}

interface ThreadState {
  topicId: string;
  mls: ClientState | null;
  cursor: number;
  startedAt: string;
}

const INBOX_KEY = "gram-inbox";
const THREAD_KEY = "gram-threads";
const CURSOR_KEY = "gram-cursors";
const THREAD_START_KEY = "gram-thread-starts";
const PAYMENT_KEY = "gram-payments";
const GROUP_KEY = "gram-groups";

function nowConsensusTimestamp(): string {
  return `${Math.floor(Date.now() / 1000)}.000000000`;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

function prefixedKey(prefix: string, key: string): string {
  return `${prefix}${key}`;
}

function accountStorageKey(prefix: string, key: string, accountId: string): string {
  return `${prefix}${key}:${accountId}`;
}

function readAccountJson<T>(
  prefix: string,
  key: string,
  accountId: string,
  fallback: T,
): T {
  const namespaced = accountStorageKey(prefix, key, accountId);
  if (localStorage.getItem(namespaced) !== null) return readJson(namespaced, fallback);
  if (prefix.length > 0) return fallback;
  return readJson(key, fallback);
}

function writeAccountJson(prefix: string, key: string, accountId: string, value: unknown): void {
  writeJson(accountStorageKey(prefix, key, accountId), value);
}

function defaultBlobStore(): BlobStore {
  const endpoint = blobStoreEndpoint();
  return endpoint ? createHttpBlobStore(endpoint) : createUnconfiguredBlobStore();
}

export function createChatService(
  mirror: MirrorClient = createMirrorClient(),
  directoryTopic: string | null = directoryTopicId(),
  keyStoreFor: (name: string) => KeyStore = indexedDbKeyStore,
  blobStore: BlobStore = defaultBlobStore(),
  storagePrefix = "",
): ChatService {
  setServerStoragePrefix(storagePrefix);

  function paymentKey(): string {
    return prefixedKey(storagePrefix, PAYMENT_KEY);
  }

  function redeemedPayments(accountId: string): Set<string> {
    const stored = readJson<Record<string, string[]>>(paymentKey(), {});
    return new Set(stored[accountId] ?? []);
  }

  function rememberPayment(accountId: string, redemptionKey: string): void {
    const stored = readJson<Record<string, string[]>>(paymentKey(), {});
    const current = new Set(stored[accountId] ?? []);
    current.add(redemptionKey);
    stored[accountId] = [...current];
    writeJson(paymentKey(), stored);
  }
  let engine: MlsEngine | null = null;
  let session: HederaWalletSession | null = null;
  const threads = new Map<string, ThreadState>();
  const groups = new Map<string, GroupRecord>();
  let directoryCursor = 0;
  const bindings: VerifiedBinding[] = [];
  const revoked = new Set<string>();
  const activeDevices = new Map<string, Set<string>>();

  function requireSession(): HederaWalletSession {
    if (!session) throw new Error("Connect a Hedera wallet first.");
    return session;
  }

  function requireEngine(): MlsEngine {
    if (!engine) throw new Error("Messaging is not ready yet.");
    return engine;
  }

  function assertLocalDeviceActive(): void {
    const current = requireSession();
    const deviceId = engine?.device.deviceId;
    if (deviceId && revoked.has(`${current.accountId}/${deviceId}`)) {
      throw new Error("This device was revoked. Reload Gram and link a new device.");
    }
  }

  async function persistThread(peer: string, thread: ThreadState): Promise<void> {
    if (!thread.mls || !session) return;
    const store = keyStoreFor(`${session.accountId}:${thread.topicId}`);
    await exportWrappedState(store, thread.mls);
    const cursors = readAccountJson<Record<string, number>>(
      storagePrefix,
      CURSOR_KEY,
      session.accountId,
      {},
    );
    cursors[thread.topicId] = thread.cursor;
    writeAccountJson(storagePrefix, CURSOR_KEY, session.accountId, cursors);
    void peer;
  }

  async function restoreThread(topicId: string): Promise<ClientState | null> {
    if (!session) return null;
    const store = keyStoreFor(`${session.accountId}:${topicId}`);
    try {
      return await importWrappedState(store);
    } catch {
      return null;
    }
  }

  function resetDirectoryState(): void {
    directoryCursor = 0;
    bindings.length = 0;
    revoked.clear();
    activeDevices.clear();
  }

  async function syncDirectory(): Promise<void> {
    if (!directoryTopic || !engine) return;
    const messages = await mirror.getMessages(directoryTopic, { afterSequence: directoryCursor });
    for (const message of messages) {
      const binding = await applyDirectoryMessage({
        directory: engine.directory,
        mirror,
        directoryTopic,
        message,
        activeDevices,
        revoked,
      });
      if (binding && !revoked.has(`${binding.account}/${binding.deviceId}`)) bindings.push(binding);
      directoryCursor = Math.max(directoryCursor, message.lastSeq);
    }
  }

  async function findPeerKeyPackage(binding: VerifiedBinding): Promise<Uint8Array | null> {
    const messages = await mirror.getMessages(binding.inboxTopic, { limit: 100 });
    let found: Uint8Array | null = null;
    for (const message of messages) {
      if (decodeEnvelope(message.payload)) continue;
      try {
        const keyPackage = decodeKeyPackageBytes(message.payload);
        const hex = [...keyPackage.leafNode.signaturePublicKey]
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");
        if (hex === binding.deviceSigningKeyHex) found = message.payload;
      } catch {
        // Inbox also carries Welcome envelopes.
      }
    }
    return found;
  }

  return {
    async ensureReady(next) {
      if (!isHederaWalletSession(next)) {
        throw new Error("Connected wallet cannot sign Hedera transactions.");
      }
      const switchingAccount = session !== null && session.accountId !== next.accountId;
      session = next;
      setServerStoragePrefix(storagePrefix);
      if (switchingAccount || !engine) {
        threads.clear();
        groups.clear();
        resetDirectoryState();
      }
      const deviceStore = keyStoreFor(`${next.accountId}:device`);
      let storedDevice = await loadDevice(deviceStore, next.accountId);
      if (!storedDevice) {
        storedDevice = await createDevice(next.accountId);
        await saveDevice(deviceStore, storedDevice);
      }
      engine = await createMlsEngine(storedDevice);
      const inboxKey = accountStorageKey(storagePrefix, INBOX_KEY, next.accountId);
      let inbox = localStorage.getItem(inboxKey);
      if (!inbox && storagePrefix.length === 0) {
        inbox = readJson<Record<string, string>>(INBOX_KEY, {})[next.accountId] ?? null;
      }
      if (!inbox) {
        inbox = await createTopic(next, mirror, "gram/1 inbox");
        localStorage.setItem(inboxKey, inbox);
        if (storagePrefix.length === 0) {
          const storedInbox = readJson<Record<string, string>>(INBOX_KEY, {});
          storedInbox[next.accountId] = inbox;
          writeJson(INBOX_KEY, storedInbox);
        }
      } else {
        localStorage.setItem(inboxKey, inbox);
      }
      if (directoryTopic) {
        await syncDirectory();
        const mls = requireEngine();
        const alreadyBound = bindings.some(
          (binding) =>
            binding.account === next.accountId &&
            binding.deviceId === mls.device.deviceId &&
            !revoked.has(`${binding.account}/${binding.deviceId}`),
        );
        if (!alreadyBound) {
          const activeCount = activeDevices.get(next.accountId)?.size ?? 0;
          if (wouldExceedDeviceCap(activeCount, false)) {
            throw new Error(DEVICE_LIMIT_NOTICE);
          }
          if (revoked.has(`${next.accountId}/${mls.device.deviceId}`)) {
            storedDevice = await createDevice(next.accountId);
            await saveDevice(deviceStore, storedDevice);
            engine = await createMlsEngine(storedDevice);
            resetDirectoryState();
            await syncDirectory();
          }
          const active = requireEngine();
          await publishKeyBinding({
            session: next,
            mirror,
            directoryTopic,
            inboxTopic: inbox,
            deviceId: active.device.deviceId,
            deviceSigningKeyHex: active.signingKeyHex(),
            submit: async (topicId, payload) => {
              await submitTopicMessage(next, topicId, payload);
            },
          });
          await submitTopicMessage(next, inbox, active.encodeOwnKeyPackage());
          await syncDirectory();
        }
      }
      const storedThreads = readAccountJson<Record<string, string>>(
        storagePrefix,
        THREAD_KEY,
        next.accountId,
        {},
      );
      const cursors = readAccountJson<Record<string, number>>(storagePrefix, CURSOR_KEY, next.accountId, {});
      const starts = readAccountJson<Record<string, string>>(
        storagePrefix,
        THREAD_START_KEY,
        next.accountId,
        {},
      );
      for (const [peer, topicId] of Object.entries(storedThreads)) {
        const mls = await restoreThread(topicId);
        threads.set(peer, {
          topicId,
          mls,
          cursor: cursors[topicId] ?? 0,
          startedAt: starts[topicId] ?? nowConsensusTimestamp(),
        });
      }
      for (const group of readAccountJson<GroupRecord[]>(storagePrefix, GROUP_KEY, next.accountId, [])) {
        groups.set(group.id, group);
        const mls = await restoreThread(group.topicId);
        threads.set(`group:${group.id}`, {
          topicId: group.topicId,
          mls,
          cursor: cursors[group.topicId] ?? 0,
          startedAt: starts[group.topicId] ?? nowConsensusTimestamp(),
        });
      }
    },

    async openPeer(peer) {
      const parsed = parseAccountId(peer);
      if (!parsed.ok) throw new Error(parsed.message);
      const account = await mirror.getAccount(parsed.accountId);
      if (!account) throw new Error(`Account ${parsed.accountId} was not found on Hedera mainnet.`);
      const existing = threads.get(parsed.accountId);
      if (existing) return { topicId: existing.topicId, status: "Thread ready." };
      if (!directoryTopic) return { topicId: null, status: MISSING_DIRECTORY_NOTICE };
      await syncDirectory();
      const binding = latestBinding(
        bindings.filter((item) => !revoked.has(`${item.account}/${item.deviceId}`)),
        parsed.accountId,
      );
      if (!binding) {
        return {
          topicId: null,
          status: `${parsed.accountId} has not published a verified Gram device binding yet. Ask them to connect on app.usegram.app.`,
        };
      }
      const keyPackage = await findPeerKeyPackage(binding);
      if (!keyPackage) {
        return {
          topicId: null,
          status: `${parsed.accountId} has a verified binding, but no KeyPackage is on their inbox yet.`,
        };
      }
      const current = requireSession();
      const mls = requireEngine();
      const peerDevice = mls.importPeer({
        account: binding.account,
        deviceId: binding.deviceId,
        keyPackage,
      });
      const topicId = await createTopic(current, mirror, "gram/1 conv");
      const opened = await mls.openDirect(peerDevice);
      await submitTopicMessage(current, topicId, opened.commitEnvelope);
      await submitTopicMessage(
        current,
        binding.inboxTopic,
        frameWelcomeForTopic(topicId, opened.welcomeBytes, opened.tree),
      );
      const thread = { topicId, mls: opened.state, cursor: 0, startedAt: nowConsensusTimestamp() };
      threads.set(parsed.accountId, thread);
      await persistThread(parsed.accountId, thread);
      const stored = readAccountJson<Record<string, string>>(
        storagePrefix,
        THREAD_KEY,
        current.accountId,
        {},
      );
      stored[parsed.accountId] = topicId;
      writeAccountJson(storagePrefix, THREAD_KEY, current.accountId, stored);
      const starts = readAccountJson<Record<string, string>>(
        storagePrefix,
        THREAD_START_KEY,
        current.accountId,
        {},
      );
      starts[topicId] = thread.startedAt;
      writeAccountJson(storagePrefix, THREAD_START_KEY, current.accountId, starts);
      return {
        topicId,
        status:
          storagePrefix.length > 0
            ? `Opened a simulated local thread with ${parsed.accountId}.`
            : `Opened a mainnet thread with ${parsed.accountId}.`,
      };
    },

    async loadThread(peer) {
      const thread = threads.get(peer);
      if (!thread) return [];
      const mls = requireEngine();
      await syncDirectory();
      const messages = await mirror.getMessages(thread.topicId, {
        afterSequence: thread.cursor,
        limit: 100,
      });
      const bubbles: ChatBubble[] = [];
      for (const message of messages) {
        thread.cursor = Math.max(thread.cursor, message.lastSeq);
        if (!thread.mls) continue;
        try {
          const decoded = await mls.decryptApp(thread.mls, thread.topicId, message);
          thread.mls = decoded.state;
          if (!decoded.plaintext || !decoded.sender) continue;
          const app = decodeAppMessage(decoded.plaintext);
          if (!app) continue;
          if (app.t === "hbar" && "transactionId" in app) {
            const receipt = await mirror.getTransaction(app.transactionId);
            const tinybars = BigInt(app.tinybars);
            const peerAccount = decoded.sender;
            const own = requireSession().accountId;
            const from = peerAccount;
            const dmPeer = peer.startsWith("group:") ? null : peer;
            if (!dmPeer) continue;
            const to = from === own ? dmPeer : own;
            const redemptionKey =
              receipt?.consensusTimestamp != null
                ? paymentRedemptionKey(receipt.transactionId || app.transactionId, receipt.consensusTimestamp)
                : null;
            if (
              receipt &&
              redemptionKey &&
              !redeemedPayments(own).has(redemptionKey) &&
              !receiptPredatesThread(receipt.consensusTimestamp, thread.startedAt) &&
              paymentMatchesTransfer(receipt, from, to, tinybars)
            ) {
              rememberPayment(own, redemptionKey);
              bubbles.push({
                from,
                amount: formatTinybars(tinybars),
                consensusTimestamp: message.consensusTimestamp,
              });
            }
            continue;
          }
          if (app.t === "attach" && "blob" in app) {
            bubbles.push({
              from: decoded.sender,
              attachment: app,
              consensusTimestamp: message.consensusTimestamp,
            });
            continue;
          }
          if ("body" in app) {
            bubbles.push({
              from: decoded.sender,
              text: app.body,
              consensusTimestamp: message.consensusTimestamp,
            });
          }
        } catch {
          // Skip envelopes this device cannot decrypt yet.
        }
      }
      await persistThread(peer, thread);
      return bubbles;
    },

    async sendText(peer, text) {
      const thread = threads.get(peer);
      if (!thread?.mls) throw new Error("Open the thread after both wallets are ready.");
      await syncDirectory();
      assertLocalDeviceActive();
      const mls = requireEngine();
      const previous = thread.mls;
      const encrypted = await mls.encryptBytes(thread.mls, encodeTextMessage(text));
      thread.mls = encrypted.state;
      try {
        await submitTopicMessage(requireSession(), thread.topicId, encrypted.envelope);
        await persistThread(peer, thread);
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
    },

    async sendHbar(peer, tinybars) {
      const current = requireSession();
      const account = await mirror.getAccount(current.accountId);
      if (!account) throw new Error("Could not read the connected account balance.");
      if (tinybars > account.tinybars) throw new Error("That amount is more than the wallet balance.");
      const sent = await transferHbar(current, peer, tinybars);
      let receipt = await mirror.getTransaction(sent.transactionId);
      for (let attempt = 0; attempt < 8 && !receipt; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        receipt = await mirror.getTransaction(sent.transactionId);
      }
      if (!receipt || !paymentMatchesTransfer(receipt, current.accountId, peer, tinybars)) {
        throw new Error("The HBAR transfer was submitted, but the mirror node has not confirmed it yet.");
      }
      if (receipt.consensusTimestamp) {
        rememberPayment(
          current.accountId,
          paymentRedemptionKey(receipt.transactionId || sent.transactionId, receipt.consensusTimestamp),
        );
      }
      await this.announcePayment(peer, sent.transactionId, tinybars);
      return { transactionId: sent.transactionId, tinybars };
    },

    async announcePayment(peer, transactionId, tinybars) {
      const thread = threads.get(peer);
      if (!thread?.mls) return;
      await syncDirectory();
      assertLocalDeviceActive();
      const mls = requireEngine();
      const previous = thread.mls;
      const encrypted = await mls.encryptBytes(
        thread.mls,
        encodePaymentMessage(transactionId, tinybars),
      );
      thread.mls = encrypted.state;
      try {
        await submitTopicMessage(requireSession(), thread.topicId, encrypted.envelope);
        await persistThread(peer, thread);
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
    },

    async pollInbox() {
      const current = session;
      const mls = engine;
      if (!current || !mls) return [];
      await syncDirectory();
      const inbox =
        localStorage.getItem(accountStorageKey(storagePrefix, INBOX_KEY, current.accountId)) ??
        (storagePrefix.length === 0
          ? readJson<Record<string, string>>(INBOX_KEY, {})[current.accountId]
          : undefined);
      if (!inbox) return [];
      const cursors = readAccountJson<Record<string, number>>(
        storagePrefix,
        CURSOR_KEY,
        current.accountId,
        {},
      );
      const after = cursors[inbox] ?? 0;
      const messages = await mirror.getMessages(inbox, { afterSequence: after, limit: 100 });
      const opened: AccountId[] = [];
      let cursor = after;
      for (const message of messages) {
        cursor = Math.max(cursor, message.lastSeq);
        const envelope = decodeEnvelope(message.payload);
        if (!envelope || envelope.kind !== EnvelopeKind.MLS_WELCOME) continue;
        try {
          const state = await mls.joinWelcome(envelope.body, mls.directory.asOfAt(message.consensusTimestamp));
          const topicId = readWelcomeTopic(envelope.body);
          if (!topicId) continue;
          const members = accountsFromState(state);
          const others = members.filter((account) => account !== current.accountId);
          const thread = { topicId, mls: state, cursor: 0, startedAt: message.consensusTimestamp };
          const starts = readAccountJson<Record<string, string>>(
            storagePrefix,
            THREAD_START_KEY,
            current.accountId,
            {},
          );
          starts[topicId] = thread.startedAt;
          writeAccountJson(storagePrefix, THREAD_START_KEY, current.accountId, starts);
          if (members.length <= 2) {
            const peer = others[0] ?? peerAccountFromState(state, current.accountId);
            if (!peer) continue;
            threads.set(peer, thread);
            await persistThread(peer, thread);
            const stored = readAccountJson<Record<string, string>>(
              storagePrefix,
              THREAD_KEY,
              current.accountId,
              {},
            );
            stored[peer] = topicId;
            writeAccountJson(storagePrefix, THREAD_KEY, current.accountId, stored);
            opened.push(peer);
            continue;
          }
          const group: GroupRecord = {
            id: newConversationId(),
            name: `Group with ${others.join(", ")}`,
            topicId,
            owner: others[0] ?? current.accountId,
            members,
            kind: "group",
          };
          groups.set(group.id, group);
          writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
          threads.set(`group:${group.id}`, thread);
          await persistThread(`group:${group.id}`, thread);
          opened.push(group.id);
        } catch {
          // Ignore Welcomes for another device or already-joined groups.
        }
      }
      cursors[inbox] = cursor;
      writeAccountJson(storagePrefix, CURSOR_KEY, current.accountId, cursors);
      return opened;
    },

    async listDevices() {
      const current = requireSession();
      await syncDirectory();
      return deviceRows(bindings, revoked, current.accountId, engine?.device.deviceId ?? null);
    },

    currentDeviceId() {
      return engine?.device.deviceId ?? null;
    },

    async revokeDevice(deviceId) {
      const current = requireSession();
      if (!directoryTopic) throw new Error(MISSING_DIRECTORY_NOTICE);
      await syncDirectory();
      const target = bindings.find(
        (binding) =>
          binding.account === current.accountId &&
          binding.deviceId === deviceId &&
          !revoked.has(`${binding.account}/${binding.deviceId}`),
      );
      if (!target) throw new Error("That device is not an active bound device of this account.");
      await publishKeyRevoke({
        session: current,
        mirror,
        directoryTopic,
        deviceId: target.deviceId,
        deviceSigningKeyHex: target.deviceSigningKeyHex,
        submit: async (topicId, payload) => {
          await submitTopicMessage(current, topicId, payload);
        },
      });
      await syncDirectory();
    },

    listGroups() {
      return [...groups.values()];
    },

    async createGroup(name, members) {
      const current = requireSession();
      if (!directoryTopic) throw new Error(MISSING_DIRECTORY_NOTICE);
      const parsed = parseMemberAccounts(members, current.accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      await syncDirectory();
      const peers = await collectPeerDevices(parsed.members);
      const mls = requireEngine();
      const topicId = await createTopic(current, mirror, "gram/1 conv");
      const opened = await mls.createGroup(peers.devices);
      if (opened.commitEnvelope.byteLength > 0) {
        await submitTopicMessage(current, topicId, opened.commitEnvelope);
        const welcome = frameWelcomeForTopic(topicId, opened.welcomeBytes, opened.tree);
        for (const inbox of peers.inboxes) {
          await submitTopicMessage(current, inbox, welcome);
        }
      }
      const group: GroupRecord = {
        id: newConversationId(),
        name: name.trim() || `Group ${parsed.members.length + 1}`,
        topicId,
        owner: current.accountId,
        members: [current.accountId, ...parsed.members],
        kind: "group",
      };
      groups.set(group.id, group);
      writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
      const thread = { topicId, mls: opened.state, cursor: 0, startedAt: nowConsensusTimestamp() };
      threads.set(`group:${group.id}`, thread);
      await persistThread(`group:${group.id}`, thread);
      const starts = readAccountJson<Record<string, string>>(
        storagePrefix,
        THREAD_START_KEY,
        current.accountId,
        {},
      );
      starts[topicId] = thread.startedAt;
      writeAccountJson(storagePrefix, THREAD_START_KEY, current.accountId, starts);
      return group;
    },

    async addGroupMembers(groupId, members) {
      const current = requireSession();
      const group = groups.get(groupId);
      if (!group) throw new Error("That group was not found on this device.");
      if (group.owner !== current.accountId) throw new Error("Only the group owner can add members.");
      const parsed = parseMemberAccounts(members, current.accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      const adding = parsed.members.filter((account) => !group.members.includes(account));
      if (!canAddMembers(group.members.length, adding.length)) throw new Error(GROUP_CAP_MESSAGE);
      if (adding.length === 0) return group;
      await syncDirectory();
      const peers = await collectPeerDevices(adding);
      const thread = threads.get(`group:${groupId}`);
      if (!thread?.mls) throw new Error("Open the group after messaging is ready.");
      const mls = requireEngine();
      const added = await mls.addMembers(thread.mls, peers.devices);
      await submitTopicMessage(current, thread.topicId, added.commitEnvelope);
      const welcome = frameWelcomeForTopic(thread.topicId, added.welcomeBytes, added.tree);
      for (const inbox of peers.inboxes) {
        await submitTopicMessage(current, inbox, welcome);
      }
      thread.mls = added.state;
      group.members = [...new Set([...group.members, ...adding])];
      groups.set(group.id, group);
      writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
      await persistThread(`group:${group.id}`, thread);
      return group;
    },

    async removeGroupMember(groupId, account) {
      const current = requireSession();
      const parsed = parseAccountId(account);
      if (!parsed.ok) throw new Error(parsed.message);
      const group = groups.get(groupId);
      if (!group) throw new Error("That group was not found on this device.");
      if (group.owner !== current.accountId) throw new Error("Only the group owner can remove members.");
      if (parsed.accountId === current.accountId) throw new Error("Leave the group instead of removing yourself.");
      const thread = threads.get(`group:${groupId}`);
      if (!thread?.mls) throw new Error("Open the group after messaging is ready.");
      const mls = requireEngine();
      const removed = await mls.removeAccounts(thread.mls, [parsed.accountId]);
      await submitTopicMessage(current, thread.topicId, removed.commitEnvelope);
      thread.mls = removed.state;
      group.members = group.members.filter((item) => item !== parsed.accountId);
      groups.set(group.id, group);
      writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
      await persistThread(`group:${group.id}`, thread);
      return group;
    },

    async leaveGroup(groupId) {
      const current = requireSession();
      const group = groups.get(groupId);
      if (!group) throw new Error("That group was not found on this device.");
      const thread = threads.get(`group:${groupId}`);
      if (thread?.mls && group.owner === current.accountId) {
        const others = group.members.filter((item) => item !== current.accountId);
        if (others.length > 0) {
          const mls = requireEngine();
          const removed = await mls.removeAccounts(thread.mls, [current.accountId]);
          await submitTopicMessage(current, thread.topicId, removed.commitEnvelope);
        }
      }
      groups.delete(groupId);
      threads.delete(`group:${groupId}`);
      writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
    },

    async loadGroupThread(groupId) {
      const group = groups.get(groupId);
      if (!group) return [];
      return this.loadThread(`group:${groupId}`);
    },

    async sendGroupText(groupId, text) {
      const thread = threads.get(`group:${groupId}`);
      if (!thread?.mls) throw new Error("Open the group after both wallets are ready.");
      await syncDirectory();
      assertLocalDeviceActive();
      const mls = requireEngine();
      const previous = thread.mls;
      const encrypted = await mls.encryptBytes(thread.mls, encodeTextMessage(text));
      thread.mls = encrypted.state;
      try {
        await submitTopicMessage(requireSession(), thread.topicId, encrypted.envelope);
        await persistThread(`group:${groupId}`, thread);
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
    },

    async sendAttachment(target, file, onProgress) {
      if (!blobStore.configured) throw new Error(MISSING_BLOB_STORE_NOTICE);
      assertAttachmentPlaintextSize(file.size);
      const threadKey = target.kind === "dm" ? target.peer : `group:${target.groupId}`;
      const thread = threads.get(threadKey);
      if (!thread?.mls) throw new Error("Open the conversation before sending an attachment.");
      await syncDirectory();
      assertLocalDeviceActive();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const encrypted = encryptAttachmentBytes(bytes);
      onProgress?.(0.15);
      const uploaded = await blobStore.uploadAttachment(encrypted.ciphertext, encrypted.ctSha256, (ratio) => {
        onProgress?.(0.15 + ratio * 0.7);
      });
      const desc = attachmentDescriptor({
        blobId: uploaded.blobId,
        encrypted,
        mime: file.type || "application/octet-stream",
        name: file.name,
      });
      await syncDirectory();
      const mls = requireEngine();
      const previous = thread.mls;
      const sealed = await mls.encryptBytes(thread.mls, encodeAttachMessage(desc));
      thread.mls = sealed.state;
      try {
        await submitTopicMessage(requireSession(), thread.topicId, sealed.envelope);
        await persistThread(threadKey, thread);
      } catch (cause) {
        thread.mls = previous;
        throw cause;
      }
      onProgress?.(1);
      return {
        from: requireSession().accountId,
        attachment: desc,
      };
    },

    async downloadAttachment(desc, onProgress) {
      if (!blobStore.configured) throw new Error(MISSING_BLOB_STORE_NOTICE);
      const ciphertext = await blobStore.downloadAttachment(desc.blob, onProgress);
      return decryptAttachmentBytes(ciphertext, desc);
    },

    blobStoreConfigured() {
      return blobStore.configured;
    },

    listServers() {
      return listServers();
    },

    async createServer(name) {
      const current = requireSession();
      const server = createServerRecord(name, current.accountId);
      const channel = server.channels[0];
      if (channel) {
        const group = await this.createGroup(`#${channel.name}`, []);
        group.kind = "channel";
        group.serverId = server.id;
        group.channelId = channel.id;
        group.name = `#${channel.name}`;
        groups.set(group.id, group);
        writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
        channel.groupId = group.id;
        upsertServer(server);
      }
      return getServer(server.id) ?? server;
    },

    async createChannel(serverId, name) {
      const current = requireSession();
      const server = addChannelRecord(serverId, name, current.accountId);
      const channel = server.channels[server.channels.length - 1];
      if (!channel) return server;
      const others = server.members.filter((account) => account !== current.accountId);
      const group = await this.createGroup(`#${channel.name}`, others);
      group.kind = "channel";
      group.serverId = server.id;
      group.channelId = channel.id;
      group.name = `#${channel.name}`;
      groups.set(group.id, group);
      writeAccountJson(storagePrefix, GROUP_KEY, current.accountId, [...groups.values()]);
      channel.groupId = group.id;
      return upsertServer(server);
    },

    async createInvite(serverId) {
      const current = requireSession();
      const invite = createInviteRecord(serverId, current.accountId);
      return { invite, url: inviteUrl(invite.code) };
    },

    lookupInvite(code) {
      return lookupInvite(code);
    },

    async redeemInvite(code) {
      const current = requireSession();
      return redeemInviteRecord(code, current.accountId);
    },

    async approvePending(serverId, account) {
      const current = requireSession();
      const parsed = parseAccountId(account);
      if (!parsed.ok) throw new Error(parsed.message);
      const server = getServer(serverId);
      if (!server) throw new Error("That server was not found on this device.");
      if (!isServerAdmin(server, current.accountId)) {
        throw new Error("Only a server admin can approve a pending member.");
      }
      if (!server.pending.includes(parsed.accountId)) {
        throw new Error("That account is not waiting for approval.");
      }
      for (const channel of server.channels) {
        const group = groups.get(channel.groupId);
        if (!group) {
          throw new Error(`Channel #${channel.name} is missing its MLS group record on this device.`);
        }
        await this.addGroupMembers(group.id, [parsed.accountId]);
      }
      const approved = approvePendingMember(serverId, parsed.accountId, current.accountId);
      return getServer(serverId) ?? approved;
    },
  };

  async function collectPeerDevices(accounts: AccountId[]): Promise<{
    devices: DeviceMaterial[];
    inboxes: string[];
  }> {
    const devices: DeviceMaterial[] = [];
    const inboxes: string[] = [];
    const mls = requireEngine();
    for (const account of accounts) {
      const active = activeBindingsForAccount(bindings, revoked, account);
      if (active.length === 0) {
        throw new Error(
          `${account} has not published a verified Gram device binding yet. Ask them to connect on app.usegram.app.`,
        );
      }
      for (const binding of active) {
        const keyPackage = await findPeerKeyPackage(binding);
        if (!keyPackage) {
          throw new Error(`${account} has a verified binding, but no KeyPackage is on their inbox yet.`);
        }
        devices.push(
          mls.importPeer({
            account: binding.account,
            deviceId: binding.deviceId,
            keyPackage,
          }),
        );
        inboxes.push(binding.inboxTopic);
      }
    }
    return { devices, inboxes };
  }
}

function readWelcomeTopic(body: Uint8Array): string | null {
  if (body.length < 2) return null;
  const len = body[0];
  if (len === undefined || body.length < 1 + len) return null;
  const topic = new TextDecoder().decode(body.subarray(1, 1 + len));
  return parseAccountId(topic).ok ? topic : null;
}
