import {
  EnvelopeKind,
  decodeEnvelope,
  type AccountId,
} from "@gram/protocol";
import type { ClientState } from "ts-mls";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import { isHederaWalletSession } from "../adapters/hedera-session.js";
import type { WalletSession } from "../adapters/interfaces.js";
import { parseAccountId } from "./account.js";
import { encodeAnnounce, parseAnnounce, type DirectoryAnnounce } from "./announce.js";
import { directoryTopicId, MISSING_DIRECTORY_NOTICE } from "./config.js";
import { createTopic, submitTopicMessage, transferHbar } from "./hcs.js";
import { createMirrorClient, type MirrorClient } from "./mirror.js";
import {
  createMlsEngine,
  frameWelcomeForTopic,
  peerAccountFromState,
  type MlsEngine,
} from "./mls-chat.js";

export interface ChatBubble {
  from: AccountId;
  text?: string;
  amount?: number;
  consensusTimestamp?: string;
}

export interface ChatService {
  ensureReady(session: WalletSession): Promise<void>;
  openPeer(peer: AccountId): Promise<{ topicId: string | null; status: string }>;
  loadThread(peer: AccountId): Promise<ChatBubble[]>;
  sendText(peer: AccountId, text: string): Promise<void>;
  sendHbar(peer: AccountId, amount: number): Promise<void>;
  pollInbox(): Promise<AccountId[]>;
}

interface ThreadState {
  topicId: string;
  mls: ClientState | null;
}

const INBOX_KEY = "gram-inbox";
const THREAD_KEY = "gram-threads";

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
): ChatService {
  let engine: MlsEngine | null = null;
  let session: HederaWalletSession | null = null;
  const threads = new Map<string, ThreadState>();

  function requireSession(): HederaWalletSession {
    if (!session) throw new Error("Connect a Hedera wallet first.");
    return session;
  }

  function requireEngine(): MlsEngine {
    if (!engine) throw new Error("Messaging is not ready yet.");
    return engine;
  }

  async function findAnnounce(account: AccountId): Promise<DirectoryAnnounce | null> {
    if (!directoryTopic) return null;
    const messages = await mirror.getMessages(directoryTopic, { limit: 100 });
    let found: DirectoryAnnounce | null = null;
    for (const message of messages) {
      const announce = parseAnnounce(message.payload);
      if (announce?.account === account) found = announce;
    }
    return found;
  }

  async function publishAnnounce(inbox: string): Promise<void> {
    if (!directoryTopic) throw new Error(MISSING_DIRECTORY_NOTICE);
    const current = requireSession();
    const mls = requireEngine();
    await submitTopicMessage(
      current,
      directoryTopic,
      encodeAnnounce({
        v: 1,
        account: current.accountId,
        inbox,
        deviceId: mls.device.deviceId,
        keyPackage: mls.encodeOwnKeyPackage(),
      }),
    );
  }

  return {
    async ensureReady(next) {
      if (!isHederaWalletSession(next)) {
        throw new Error("Connected wallet cannot sign Hedera transactions.");
      }
      session = next;
      engine = await createMlsEngine(next.accountId);
      const storedInbox = readJson<Record<string, string>>(INBOX_KEY, {});
      let inbox = storedInbox[next.accountId];
      if (!inbox) {
        inbox = await createTopic(next, mirror, "gram/1 inbox");
        storedInbox[next.accountId] = inbox;
        writeJson(INBOX_KEY, storedInbox);
      }
      if (directoryTopic) await publishAnnounce(inbox);
      const storedThreads = readJson<Record<string, string>>(THREAD_KEY, {});
      for (const [peer, topicId] of Object.entries(storedThreads)) {
        threads.set(peer, { topicId, mls: null });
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
      const announce = await findAnnounce(parsed.accountId);
      if (!announce) {
        return {
          topicId: null,
          status: `${parsed.accountId} has not published a Gram inbox yet. Ask them to connect on app.usegram.app.`,
        };
      }
      const current = requireSession();
      const mls = requireEngine();
      const peerDevice = mls.importPeer(announce);
      const topicId = await createTopic(current, mirror, "gram/1 conv");
      const opened = await mls.openDirect(peerDevice);
      await submitTopicMessage(current, topicId, opened.commitEnvelope);
      await submitTopicMessage(
        current,
        announce.inbox,
        frameWelcomeForTopic(topicId, opened.welcomeBytes, opened.tree),
      );
      threads.set(parsed.accountId, { topicId, mls: opened.state });
      const stored = readJson<Record<string, string>>(THREAD_KEY, {});
      stored[parsed.accountId] = topicId;
      writeJson(THREAD_KEY, stored);
      return { topicId, status: `Opened a mainnet thread with ${parsed.accountId}.` };
    },

    async loadThread(peer) {
      const thread = threads.get(peer);
      if (!thread) return [];
      const mls = requireEngine();
      const messages = await mirror.getMessages(thread.topicId, { limit: 100 });
      const bubbles: ChatBubble[] = [];
      for (const message of messages) {
        if (!thread.mls) continue;
        try {
          const decoded = await mls.decryptApp(thread.mls, thread.topicId, message);
          thread.mls = decoded.state;
          if (!decoded.text) continue;
          const payment = /^pay:([0-9]+(?:\.[0-9]+)?)$/.exec(decoded.text);
          if (payment) {
            bubbles.push({
              from: peer,
              amount: Number(payment[1]),
              consensusTimestamp: message.consensusTimestamp,
            });
          } else {
            bubbles.push({
              from: peer,
              text: decoded.text,
              consensusTimestamp: message.consensusTimestamp,
            });
          }
        } catch {
          // Skip envelopes this device cannot decrypt yet.
        }
      }
      return bubbles;
    },

    async sendText(peer, text) {
      const thread = threads.get(peer);
      if (!thread?.mls) throw new Error("Open the thread after both wallets are ready.");
      const mls = requireEngine();
      const encrypted = await mls.encryptText(thread.mls, text);
      thread.mls = encrypted.state;
      await submitTopicMessage(requireSession(), thread.topicId, encrypted.envelope);
    },

    async sendHbar(peer, amount) {
      await transferHbar(requireSession(), peer, amount);
      const thread = threads.get(peer);
      if (thread?.mls) {
        const mls = requireEngine();
        const encrypted = await mls.encryptText(thread.mls, `pay:${amount}`);
        thread.mls = encrypted.state;
        await submitTopicMessage(requireSession(), thread.topicId, encrypted.envelope);
      }
    },

    async pollInbox() {
      const current = session;
      const mls = engine;
      if (!current || !mls) return [];
      const inbox = readJson<Record<string, string>>(INBOX_KEY, {})[current.accountId];
      if (!inbox) return [];
      const messages = await mirror.getMessages(inbox, { limit: 100 });
      const opened: AccountId[] = [];
      for (const message of messages) {
        const envelope = decodeEnvelope(message.payload);
        if (!envelope || envelope.kind !== EnvelopeKind.MLS_WELCOME) continue;
        try {
          const state = await mls.joinWelcome(envelope.body);
          const topicId = readWelcomeTopic(envelope.body);
          const peer = topicId ? peerAccountFromState(state, current.accountId) : null;
          if (!topicId || !peer) continue;
          threads.set(peer, { topicId, mls: state });
          const stored = readJson<Record<string, string>>(THREAD_KEY, {});
          stored[peer] = topicId;
          writeJson(THREAD_KEY, stored);
          opened.push(peer);
        } catch {
          // Ignore Welcomes for another device or already-joined groups.
        }
      }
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
