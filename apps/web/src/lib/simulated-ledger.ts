import { FakeLedger, type AccountKey } from "@gram/ledger";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import { formatTinybars } from "./hbar.js";
import type { MirrorClient, MirrorTransaction } from "./mirror.js";

export const SIMULATED_LEDGER_STORAGE_KEY = "gram-simulated-ledger";
export const SIMULATED_LEDGER_CHANNEL = "gram-simulated-ledger";
export const SIMULATED_STARTING_TINYBARS = 100_000_000_000n;

type LedgerOp =
  | { t: "key"; account: string; keyHex: string }
  | { t: "topic"; memo: string; topicId: string }
  | {
      t: "submit";
      topicId: string;
      payloadB64: string;
      firstSeq: number;
      lastSeq: number;
      stamps: Record<string, string>;
    }
  | { t: "balance"; account: string; tinybars: string };

interface StoredTx {
  transactionId: string;
  entityId: string | null;
  consensusTimestamp: string | null;
  result: string | null;
  transfers: Array<{ account: string; tinybars: string }>;
}

interface LedgerSnapshot {
  version: number;
  directoryTopic: string | null;
  ops: LedgerOp[];
  txs: Record<string, StoredTx>;
}

export interface BrowserFakeLedger {
  mirror: MirrorClient;
  ensureReady(): Promise<void>;
  directoryTopic(): string | null;
  registerAccount(accountId: string, keyHex: string): Promise<void>;
  execute(accountId: string, bytes: Uint8Array): Promise<{ transactionId: string }>;
  submit(
    topicId: string,
    payload: Uint8Array,
  ): Promise<{ firstSeq: number; lastSeq: number; consensusTimestamp: string }>;
  reload(): Promise<void>;
  subscribe(cb: () => void): () => void;
}

const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;
let memorySnapshot: LedgerSnapshot | null = null;

function emptySnapshot(): LedgerSnapshot {
  return { version: 0, directoryTopic: null, ops: [], txs: {} };
}

function readSnapshot(): LedgerSnapshot {
  try {
    const raw = localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY);
    if (!raw) return memorySnapshot ?? emptySnapshot();
    const parsed = JSON.parse(raw) as LedgerSnapshot;
    if (!parsed || !Array.isArray(parsed.ops)) return emptySnapshot();
    return parsed;
  } catch {
    return emptySnapshot();
  }
}

function writeSnapshot(snapshot: LedgerSnapshot): void {
  memorySnapshot = snapshot;
  localStorage.setItem(SIMULATED_LEDGER_STORAGE_KEY, JSON.stringify(snapshot));
}

function nowStamp(): string {
  const ms = Date.now();
  const seconds = Math.floor(ms / 1000);
  const nanos = String((ms % 1000) * 1_000_000).padStart(9, "0");
  return `${seconds}.${nanos}`;
}

function bytesToB64(bytes: Uint8Array): string {
  return encodeBase64Url(bytes);
}

function b64ToBytes(value: string): Uint8Array {
  return decodeBase64Url(value) ?? new Uint8Array();
}

function notify(): void {
  for (const listener of listeners) listener();
  try {
    channel?.postMessage({ type: "updated", version: readSnapshot().version });
  } catch {
    // BroadcastChannel can be missing in some test environments.
  }
}

function ensureChannel(): void {
  if (channel || typeof BroadcastChannel === "undefined") return;
  channel = new BroadcastChannel(SIMULATED_LEDGER_CHANNEL);
  channel.onmessage = () => {
    memorySnapshot = null;
    for (const listener of listeners) listener();
  };
}

async function replay(snapshot: LedgerSnapshot): Promise<{
  ledger: FakeLedger;
  stamps: Map<string, string>;
  balances: Map<string, bigint>;
}> {
  const ledger = new FakeLedger();
  const stamps = new Map<string, string>();
  const balances = new Map<string, bigint>();
  for (const op of snapshot.ops) {
    if (op.t === "key") {
      const key: AccountKey = { type: "ED25519", keyHex: op.keyHex };
      ledger.setAccountKey(op.account, key);
      if (!balances.has(op.account)) balances.set(op.account, SIMULATED_STARTING_TINYBARS);
    } else if (op.t === "topic") {
      const topicId = await ledger.createTopic({ memo: op.memo });
      if (topicId !== op.topicId) {
        throw new Error("Simulated ledger topic replay diverged.");
      }
    } else if (op.t === "submit") {
      await ledger.submit(op.topicId, b64ToBytes(op.payloadB64));
      for (const [seq, stamp] of Object.entries(op.stamps)) {
        stamps.set(`${op.topicId}:${seq}`, stamp);
      }
    } else if (op.t === "balance") {
      balances.set(op.account, BigInt(op.tinybars));
    }
  }
  return { ledger, stamps, balances };
}

function serializeTx(tx: MirrorTransaction): StoredTx {
  return {
    transactionId: tx.transactionId,
    entityId: tx.entityId,
    consensusTimestamp: tx.consensusTimestamp,
    result: tx.result,
    transfers: tx.transfers.map((transfer) => ({
      account: transfer.account,
      tinybars: transfer.tinybars.toString(),
    })),
  };
}

function deserializeTx(tx: StoredTx): MirrorTransaction {
  return {
    transactionId: tx.transactionId,
    entityId: tx.entityId,
    consensusTimestamp: tx.consensusTimestamp,
    result: tx.result,
    transfers: tx.transfers.map((transfer) => ({
      account: transfer.account,
      tinybars: BigInt(transfer.tinybars),
    })),
  };
}

export function resetBrowserFakeLedgerForTests(options: { keepStorage?: boolean } = {}): void {
  memorySnapshot = null;
  listeners.clear();
  if (channel) {
    channel.close();
    channel = null;
  }
  if (!options.keepStorage) {
    try {
      localStorage.removeItem(SIMULATED_LEDGER_STORAGE_KEY);
    } catch {
      // Ignore storage access failures in tests.
    }
  }
}

export function createBrowserFakeLedger(): BrowserFakeLedger {
  ensureChannel();
  let ledger = new FakeLedger();
  let stamps = new Map<string, string>();
  let balances = new Map<string, bigint>();
  let snapshot = emptySnapshot();
  let loadedVersion = -1;
  let ready: Promise<void> | null = null;
  let txCounter = 1;

  async function load(): Promise<void> {
    snapshot = readSnapshot();
    if (snapshot.version === loadedVersion && loadedVersion >= 0) return;
    const replayed = await replay(snapshot);
    ledger = replayed.ledger;
    stamps = replayed.stamps;
    balances = replayed.balances;
    loadedVersion = snapshot.version;
    txCounter = Object.keys(snapshot.txs).length + 1;
  }

  async function persist(next: LedgerSnapshot): Promise<void> {
    next.version = snapshot.version + 1;
    writeSnapshot(next);
    snapshot = next;
    loadedVersion = next.version;
    notify();
  }

  function stampFor(topicId: string, seq: number, fallback: string): string {
    return stamps.get(`${topicId}:${seq}`) ?? fallback;
  }

  const handle: BrowserFakeLedger = {
    mirror: {
      async getAccount(accountId) {
        await handle.reload();
        const parsed = parseAccountId(accountId);
        if (!parsed.ok) throw new Error(parsed.message);
        const key = await ledger.getAccountKey(parsed.accountId);
        if (key.type === "UNSUPPORTED") return null;
        const tinybars = balances.get(parsed.accountId) ?? SIMULATED_STARTING_TINYBARS;
        return {
          accountId: parsed.accountId,
          tinybars,
          hbar: formatTinybars(tinybars),
          keyType: key.type,
          keyHex: key.keyHex,
        };
      },
      async getMessages(topicId, options = {}) {
        await handle.reload();
        try {
          const messages = await ledger.getMessages(topicId, options);
          return messages.map((message) => ({
            ...message,
            consensusTimestamp: stampFor(message.topicId, message.lastSeq, message.consensusTimestamp),
          }));
        } catch {
          return [];
        }
      },
      async getTransaction(transactionId) {
        await handle.reload();
        const stored = snapshot.txs[transactionId] ?? snapshot.txs[transactionId.replace("@", "-")];
        return stored ? deserializeTx(stored) : null;
      },
    },

    async ensureReady() {
      if (!ready) {
        ready = (async () => {
          await load();
          if (!snapshot.directoryTopic) {
            const topicId = await ledger.createTopic({ memo: "gram/1 dir" });
            const next: LedgerSnapshot = {
              ...snapshot,
              directoryTopic: topicId,
              ops: [...snapshot.ops, { t: "topic", memo: "gram/1 dir", topicId }],
            };
            await persist(next);
          }
        })();
      }
      await ready;
      await handle.reload();
    },

    directoryTopic() {
      return snapshot.directoryTopic ?? readSnapshot().directoryTopic;
    },

    async registerAccount(accountId, keyHex) {
      await handle.ensureReady();
      await load();
      const parsed = parseAccountId(accountId);
      if (!parsed.ok) throw new Error(parsed.message);
      const existing = snapshot.ops.find((op) => op.t === "key" && op.account === parsed.accountId);
      if (existing && existing.t === "key") {
        if (existing.keyHex !== keyHex) {
          throw new Error("That simulated account is already bound to a different local key.");
        }
        return;
      }
      ledger.setAccountKey(parsed.accountId, { type: "ED25519", keyHex });
      balances.set(parsed.accountId, SIMULATED_STARTING_TINYBARS);
      await persist({
        ...snapshot,
        ops: [
          ...snapshot.ops,
          { t: "key", account: parsed.accountId, keyHex },
          { t: "balance", account: parsed.accountId, tinybars: SIMULATED_STARTING_TINYBARS.toString() },
        ],
      });
    },

    async submit(topicId, payload) {
      await handle.ensureReady();
      await load();
      const result = await ledger.submit(topicId, payload);
      const stamp = nowStamp();
      const stampMap: Record<string, string> = {};
      for (let seq = result.firstSeq; seq <= result.lastSeq; seq++) {
        stamps.set(`${topicId}:${seq}`, stamp);
        stampMap[String(seq)] = stamp;
      }
      await persist({
        ...snapshot,
        ops: [
          ...snapshot.ops,
          {
            t: "submit",
            topicId,
            payloadB64: bytesToB64(payload),
            firstSeq: result.firstSeq,
            lastSeq: result.lastSeq,
            stamps: stampMap,
          },
        ],
      });
      return { ...result, consensusTimestamp: stamp };
    },

    async execute(accountId, bytes) {
      await handle.ensureReady();
      await import("../polyfills.js");
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction, TransferTransaction } =
        await import("@hiero-ledger/sdk");
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const stamp = nowStamp();
      const transactionId = `simulated:${accountId}@${stamp}.${String(txCounter).padStart(4, "0")}`;
      txCounter += 1;
      if (tx instanceof TopicCreateTransaction) {
        await load();
        const topicId = await ledger.createTopic({ memo: tx.topicMemo ?? "gram/1" });
        snapshot.txs[transactionId] = serializeTx({
          transactionId,
          entityId: topicId,
          consensusTimestamp: stamp,
          result: "SUCCESS",
          transfers: [],
        });
        await persist({
          ...snapshot,
          ops: [...snapshot.ops, { t: "topic", memo: tx.topicMemo ?? "gram/1", topicId }],
          txs: { ...snapshot.txs },
        });
        return { transactionId };
      }
      if (tx instanceof TopicMessageSubmitTransaction) {
        const topicId = tx.topicId?.toString() ?? "";
        const message = tx.message;
        const payload =
          typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message ?? []);
        const submitted = await handle.submit(topicId, payload);
        snapshot.txs[transactionId] = serializeTx({
          transactionId,
          entityId: topicId,
          consensusTimestamp: submitted.consensusTimestamp,
          result: "SUCCESS",
          transfers: [],
        });
        await persist({ ...snapshot, txs: { ...snapshot.txs } });
        return { transactionId };
      }
      if (tx instanceof TransferTransaction) {
        await load();
        const transfers = tx.hbarTransfersList.map((transfer) => ({
          account: transfer.accountId.toString(),
          tinybars: BigInt(transfer.amount.toTinybars().toString()),
        }));
        for (const transfer of transfers) {
          const current = balances.get(transfer.account) ?? SIMULATED_STARTING_TINYBARS;
          balances.set(transfer.account, current + transfer.tinybars);
        }
        const balanceOps: LedgerOp[] = [...balances.entries()].map(([account, tinybars]) => ({
          t: "balance" as const,
          account,
          tinybars: tinybars.toString(),
        }));
        snapshot.txs[transactionId] = serializeTx({
          transactionId,
          entityId: null,
          consensusTimestamp: stamp,
          result: "SUCCESS",
          transfers,
        });
        await persist({
          ...snapshot,
          ops: [...snapshot.ops, ...balanceOps],
          txs: { ...snapshot.txs },
        });
        return { transactionId };
      }
      throw new Error("Simulated wallet can only create topics, submit HCS messages, or send simulated HBAR.");
    },

    async reload() {
      const latest = readSnapshot();
      if (latest.version !== loadedVersion) {
        ready = null;
        await load();
      }
    },

    subscribe(cb) {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };

  return handle;
}
