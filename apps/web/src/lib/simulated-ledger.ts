import { FakeLedger, type AccountKey } from "@gram/ledger";
import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import { formatTinybars } from "./hbar.js";
import type { MirrorClient, MirrorTransaction } from "./mirror.js";

export const SIMULATED_LEDGER_STORAGE_KEY = "gram-simulated-ledger";
export const SIMULATED_LEDGER_CHANNEL = "gram-simulated-ledger";
export const SIMULATED_LEDGER_LOCK = "gram-simulated-ledger";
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
  revision: string;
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
let storageListening = false;
let localLock: Promise<void> = Promise.resolve();

function emptySnapshot(): LedgerSnapshot {
  return { version: 0, revision: "0:0", directoryTopic: null, ops: [], txs: {} };
}

function nextRevision(version: number): string {
  const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(8)));
  return `${version}:${nonce}`;
}

function readSnapshot(): LedgerSnapshot {
  try {
    const raw = localStorage.getItem(SIMULATED_LEDGER_STORAGE_KEY);
    if (!raw) return emptySnapshot();
    const parsed = JSON.parse(raw) as LedgerSnapshot;
    if (!parsed || !Array.isArray(parsed.ops)) return emptySnapshot();
    if (typeof parsed.revision !== "string") {
      parsed.revision = `${parsed.version ?? 0}:legacy`;
    }
    return parsed;
  } catch {
    return emptySnapshot();
  }
}

function writeSnapshot(snapshot: LedgerSnapshot): void {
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
    channel?.postMessage({ type: "updated", revision: readSnapshot().revision });
  } catch {
    // BroadcastChannel can be missing in some test environments.
  }
}

function onExternalUpdate(): void {
  for (const listener of listeners) listener();
}

function ensureChannel(): void {
  if (!channel && typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(SIMULATED_LEDGER_CHANNEL);
    channel.onmessage = () => onExternalUpdate();
  }
  if (!storageListening && typeof window !== "undefined") {
    storageListening = true;
    window.addEventListener("storage", (event) => {
      if (event.key === SIMULATED_LEDGER_STORAGE_KEY || event.key === null) onExternalUpdate();
    });
  }
}

async function withLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks?.request) {
    return locks.request(SIMULATED_LEDGER_LOCK, fn);
  }
  let release: () => void = () => undefined;
  const previous = localLock;
  localLock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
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

export function clearSimulatedLedgerMemory(): void {
  for (const listener of listeners) listener();
}

export function resetBrowserFakeLedgerForTests(options: { keepStorage?: boolean } = {}): void {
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
  let loadedRevision = "";
  let ready: Promise<void> | null = null;
  let txCounter = 1;

  async function loadUnlocked(): Promise<void> {
    snapshot = readSnapshot();
    if (snapshot.revision === loadedRevision && loadedRevision.length > 0) return;
    const replayed = await replay(snapshot);
    ledger = replayed.ledger;
    stamps = replayed.stamps;
    balances = replayed.balances;
    loadedRevision = snapshot.revision;
    txCounter = Object.keys(snapshot.txs).length + 1;
  }

  async function persistUnlocked(next: LedgerSnapshot): Promise<void> {
    next.version = snapshot.version + 1;
    next.revision = nextRevision(next.version);
    writeSnapshot(next);
    snapshot = next;
    loadedRevision = next.revision;
    notify();
  }

  function stampFor(topicId: string, seq: number, fallback: string): string {
    return stamps.get(`${topicId}:${seq}`) ?? fallback;
  }

  function nextTransactionId(accountId: string, stamp: string): string {
    const suffix = encodeBase64Url(crypto.getRandomValues(new Uint8Array(4)));
    const id = `simulated:${accountId}@${stamp}.${String(txCounter).padStart(4, "0")}.${suffix}`;
    txCounter += 1;
    return id;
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
        ready = withLedgerLock(async () => {
          await loadUnlocked();
          if (!snapshot.directoryTopic) {
            const topicId = await ledger.createTopic({ memo: "gram/1 dir" });
            await persistUnlocked({
              ...snapshot,
              directoryTopic: topicId,
              ops: [...snapshot.ops, { t: "topic", memo: "gram/1 dir", topicId }],
            });
          }
        });
      }
      await ready;
      await handle.reload();
    },

    directoryTopic() {
      return snapshot.directoryTopic ?? readSnapshot().directoryTopic;
    },

    async registerAccount(accountId, keyHex) {
      await handle.ensureReady();
      await withLedgerLock(async () => {
        await loadUnlocked();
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
        await persistUnlocked({
          ...snapshot,
          ops: [
            ...snapshot.ops,
            { t: "key", account: parsed.accountId, keyHex },
            { t: "balance", account: parsed.accountId, tinybars: SIMULATED_STARTING_TINYBARS.toString() },
          ],
        });
      });
    },

    async submit(topicId, payload) {
      await handle.ensureReady();
      return withLedgerLock(async () => {
        await loadUnlocked();
        const result = await ledger.submit(topicId, payload);
        const stamp = nowStamp();
        const stampMap: Record<string, string> = {};
        for (let seq = result.firstSeq; seq <= result.lastSeq; seq++) {
          stamps.set(`${topicId}:${seq}`, stamp);
          stampMap[String(seq)] = stamp;
        }
        await persistUnlocked({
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
      });
    },

    async execute(accountId, bytes) {
      await handle.ensureReady();
      await import("../polyfills.js");
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction, TransferTransaction } =
        await import("@hiero-ledger/sdk");
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const stamp = nowStamp();
      if (tx instanceof TopicCreateTransaction) {
        return withLedgerLock(async () => {
          await loadUnlocked();
          const transactionId = nextTransactionId(accountId, stamp);
          const topicId = await ledger.createTopic({ memo: tx.topicMemo ?? "gram/1" });
          await persistUnlocked({
            ...snapshot,
            ops: [...snapshot.ops, { t: "topic", memo: tx.topicMemo ?? "gram/1", topicId }],
            txs: {
              ...snapshot.txs,
              [transactionId]: serializeTx({
                transactionId,
                entityId: topicId,
                consensusTimestamp: stamp,
                result: "SUCCESS",
                transfers: [],
              }),
            },
          });
          return { transactionId };
        });
      }
      if (tx instanceof TopicMessageSubmitTransaction) {
        const topicId = tx.topicId?.toString() ?? "";
        const message = tx.message;
        const payload =
          typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message ?? []);
        return withLedgerLock(async () => {
          await loadUnlocked();
          const transactionId = nextTransactionId(accountId, stamp);
          const result = await ledger.submit(topicId, payload);
          const submitStamp = nowStamp();
          const stampMap: Record<string, string> = {};
          for (let seq = result.firstSeq; seq <= result.lastSeq; seq++) {
            stamps.set(`${topicId}:${seq}`, submitStamp);
            stampMap[String(seq)] = submitStamp;
          }
          await persistUnlocked({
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
            txs: {
              ...snapshot.txs,
              [transactionId]: serializeTx({
                transactionId,
                entityId: topicId,
                consensusTimestamp: submitStamp,
                result: "SUCCESS",
                transfers: [],
              }),
            },
          });
          return { transactionId };
        });
      }
      if (tx instanceof TransferTransaction) {
        return withLedgerLock(async () => {
          await loadUnlocked();
          const transfers = tx.hbarTransfersList.map((transfer) => ({
            account: transfer.accountId.toString(),
            tinybars: BigInt(transfer.amount.toTinybars().toString()),
          }));
          const sum = transfers.reduce((total, transfer) => total + transfer.tinybars, 0n);
          if (sum !== 0n) {
            throw new Error("Simulated HBAR transfers must sum to zero.");
          }
          const debits = transfers.filter((transfer) => transfer.tinybars < 0n);
          if (debits.length === 0 || debits.some((transfer) => transfer.account !== accountId)) {
            throw new Error("Simulated HBAR debit must come from the connected account.");
          }
          const nextBalances = new Map(balances);
          const modified = new Set<string>();
          for (const transfer of transfers) {
            const current = nextBalances.get(transfer.account) ?? SIMULATED_STARTING_TINYBARS;
            const updated = current + transfer.tinybars;
            if (updated < 0n) {
              throw new Error("That amount is more than the simulated wallet balance.");
            }
            nextBalances.set(transfer.account, updated);
            modified.add(transfer.account);
          }
          for (const [account, tinybars] of nextBalances) balances.set(account, tinybars);
          const transactionId = nextTransactionId(accountId, stamp);
          const balanceOps: LedgerOp[] = [...modified].map((account) => ({
            t: "balance" as const,
            account,
            tinybars: (nextBalances.get(account) ?? 0n).toString(),
          }));
          await persistUnlocked({
            ...snapshot,
            ops: [...snapshot.ops, ...balanceOps],
            txs: {
              ...snapshot.txs,
              [transactionId]: serializeTx({
                transactionId,
                entityId: null,
                consensusTimestamp: stamp,
                result: "SUCCESS",
                transfers,
              }),
            },
          });
          return { transactionId };
        });
      }
      throw new Error("Simulated wallet can only create topics, submit HCS messages, or send simulated HBAR.");
    },

    async reload() {
      const latest = readSnapshot();
      if (latest.revision !== loadedRevision) {
        ready = null;
        await loadUnlocked();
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
