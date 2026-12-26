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
import { decodeAppMessage, encodePaymentMessage, encodeTextMessage } from "./app-message.js";
import { directoryTopicId, MISSING_DIRECTORY_NOTICE } from "./config.js";
import {
  applyDirectoryMessage,
  latestBinding,
  publishKeyBinding,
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
  createMlsEngine,
  decodeKeyPackageBytes,
  frameWelcomeForTopic,
  peerAccountFromState,
  type MlsEngine,
} from "./mls-chat.js";

export interface ChatBubble {
  from: AccountId;
  text?: string;
  amount?: string;
  consensusTimestamp?: string;
}

export interface ChatService {
  ensureReady(session: WalletSession): Promise<void>;
  openPeer(peer: AccountId): Promise<{ topicId: string | null; status: string }>;
  loadThread(peer: AccountId): Promise<ChatBubble[]>;
  sendText(peer: AccountId, text: string): Promise<void>;
  sendHbar(peer: AccountId, tinybars: bigint): Promise<{ transactionId: string; tinybars: bigint }>;
  announcePayment(peer: AccountId, transactionId: string, tinybars: bigint): Promise<void>;
  pollInbox(): Promise<AccountId[]>;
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

function nowConsensusTimestamp(): string {
  return `${Math.floor(Date.now() / 1000)}.000000000`;
}

function redeemedPayments(accountId: string): Set<string> {
  const stored = readJson<Record<string, string[]>>(PAYMENT_KEY, {});
  return new Set(stored[accountId] ?? []);
}

function rememberPayment(accountId: string, redemptionKey: string): void {
  const stored = readJson<Record<string, string[]>>(PAYMENT_KEY, {});
  const current = new Set(stored[accountId] ?? []);
  current.add(redemptionKey);
  stored[accountId] = [...current];
  writeJson(PAYMENT_KEY, stored);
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

export function createChatService(
  mirror: MirrorClient = createMirrorClient(),
  directoryTopic: string | null = directoryTopicId(),
  keyStoreFor: (name: string) => KeyStore = indexedDbKeyStore,
): ChatService {
  let engine: MlsEngine | null = null;
  let session: HederaWalletSession | null = null;
  const threads = new Map<string, ThreadState>();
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

  async function persistThread(peer: string, thread: ThreadState): Promise<void> {
    if (!thread.mls || !session) return;
    const store = keyStoreFor(`${session.accountId}:${thread.topicId}`);
    await exportWrappedState(store, thread.mls);
    const cursors = readJson<Record<string, number>>(CURSOR_KEY, {});
    cursors[thread.topicId] = thread.cursor;
    writeJson(CURSOR_KEY, cursors);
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
      session = next;
      const deviceStore = keyStoreFor(`${next.accountId}:device`);
      let storedDevice = await loadDevice(deviceStore, next.accountId);
      if (!storedDevice) {
        storedDevice = await createDevice(next.accountId);
        await saveDevice(deviceStore, storedDevice);
      }
      engine = await createMlsEngine(storedDevice);
      const storedInbox = readJson<Record<string, string>>(INBOX_KEY, {});
      let inbox = storedInbox[next.accountId];
      if (!inbox) {
        inbox = await createTopic(next, mirror, "gram/1 inbox");
        storedInbox[next.accountId] = inbox;
        writeJson(INBOX_KEY, storedInbox);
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
          if (revoked.has(`${next.accountId}/${mls.device.deviceId}`)) {
            storedDevice = await createDevice(next.accountId);
            await saveDevice(deviceStore, storedDevice);
            engine = await createMlsEngine(storedDevice);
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
      const storedThreads = readJson<Record<string, string>>(THREAD_KEY, {});
      const cursors = readJson<Record<string, number>>(CURSOR_KEY, {});
      const starts = readJson<Record<string, string>>(THREAD_START_KEY, {});
      for (const [peer, topicId] of Object.entries(storedThreads)) {
        const mls = await restoreThread(topicId);
        threads.set(peer, {
          topicId,
          mls,
          cursor: cursors[topicId] ?? 0,
          startedAt: starts[topicId] ?? nowConsensusTimestamp(),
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
      const stored = readJson<Record<string, string>>(THREAD_KEY, {});
      stored[parsed.accountId] = topicId;
      writeJson(THREAD_KEY, stored);
      const starts = readJson<Record<string, string>>(THREAD_START_KEY, {});
      starts[topicId] = thread.startedAt;
      writeJson(THREAD_START_KEY, starts);
      return { topicId, status: `Opened a mainnet thread with ${parsed.accountId}.` };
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
            const to = from === own ? peer : own;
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
      const inbox = readJson<Record<string, string>>(INBOX_KEY, {})[current.accountId];
      if (!inbox) return [];
      const cursors = readJson<Record<string, number>>(CURSOR_KEY, {});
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
          const peer = topicId ? peerAccountFromState(state, current.accountId) : null;
          if (!topicId || !peer) continue;
          const thread = { topicId, mls: state, cursor: 0, startedAt: message.consensusTimestamp };
          const starts = readJson<Record<string, string>>(THREAD_START_KEY, {});
          starts[topicId] = thread.startedAt;
          writeJson(THREAD_START_KEY, starts);
          threads.set(peer, thread);
          await persistThread(peer, thread);
          const stored = readJson<Record<string, string>>(THREAD_KEY, {});
          stored[peer] = topicId;
          writeJson(THREAD_KEY, stored);
          opened.push(peer);
        } catch {
          // Ignore Welcomes for another device or already-joined groups.
        }
      }
      cursors[inbox] = cursor;
      writeJson(CURSOR_KEY, cursors);
      return opened;
    },
  };
}

function readWelcomeTopic(body: Uint8Array): string | null {
  if (body.length < 2) return null;
  const len = body[0];
  if (len === undefined || body.length < 1 + len) return null;
  const topic = new TextDecoder().decode(body.subarray(1, 1 + len));
  return parseAccountId(topic).ok ? topic : null;
}
