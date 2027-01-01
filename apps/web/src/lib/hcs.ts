import type { Bytes, TopicId } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import type { MirrorClient } from "./mirror.js";
import { PAYMENT_VALID_DURATION_SECONDS } from "./payment-ids.js";

async function sdk() {
  await import("../polyfills.js");
  return import("@hiero-ledger/sdk");
}

async function freezeBytes(build: () => Promise<{ toBytes(): Uint8Array }>): Promise<Uint8Array> {
  const tx = await build();
  return tx.toBytes();
}

/** Mainnet consensus nodes used only to freeze a client-generated payment transaction. */
const MAINNET_FREEZE_NODES = ["0.0.3", "0.0.4", "0.0.5", "0.0.6"] as const;

async function waitForEntity(mirror: MirrorClient, transactionId: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const row = await mirror.getTransaction(transactionId);
    if (row?.entityId) {
      const parsed = parseAccountId(row.entityId);
      if (parsed.ok) return parsed.accountId;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error("Mirror node did not return the new topic ID yet. Try again in a few seconds.");
}

export async function createTopic(
  session: HederaWalletSession,
  mirror: MirrorClient,
  memo: string,
): Promise<TopicId> {
  const { TopicCreateTransaction } = await sdk();
  const bytes = await freezeBytes(async () => new TopicCreateTransaction().setTopicMemo(memo));
  const result = await session.executeTransaction(bytes);
  return waitForEntity(mirror, result.transactionId);
}

export async function submitTopicMessage(
  session: HederaWalletSession,
  topicId: TopicId,
  payload: Bytes,
): Promise<{ transactionId: string }> {
  const parsed = parseAccountId(topicId);
  if (!parsed.ok) throw new Error(parsed.message);
  const { TopicMessageSubmitTransaction } = await sdk();
  const bytes = await freezeBytes(async () =>
    new TopicMessageSubmitTransaction().setTopicId(parsed.accountId).setMessage(payload),
  );
  return session.executeTransaction(bytes);
}

export async function buildFrozenHbarTransfer(
  fromAccount: string,
  toAccount: string,
  tinybars: bigint,
): Promise<{ bytes: Uint8Array; transactionId: string }> {
  const from = parseAccountId(fromAccount);
  const to = parseAccountId(toAccount);
  if (!from.ok) throw new Error(from.message);
  if (!to.ok) throw new Error(to.message);
  if (tinybars <= 0n) throw new Error("Enter an HBAR amount greater than zero.");
  const { AccountId, Hbar, TransactionId, TransferTransaction } = await sdk();
  const amount = Hbar.fromTinybars(tinybars.toString());
  const debit = Hbar.fromTinybars((-tinybars).toString());
  const transactionId = TransactionId.generate(from.accountId);
  const tx = new TransferTransaction()
    .addHbarTransfer(from.accountId, debit)
    .addHbarTransfer(to.accountId, amount)
    .setTransactionId(transactionId)
    .setTransactionValidDuration(PAYMENT_VALID_DURATION_SECONDS)
    .setNodeAccountIds(MAINNET_FREEZE_NODES.map((id) => AccountId.fromString(id)));
  tx.freeze();
  return { bytes: tx.toBytes(), transactionId: transactionId.toString() };
}

export async function transferHbar(
  session: HederaWalletSession,
  toAccount: string,
  tinybars: bigint,
): Promise<{ transactionId: string }> {
  const frozen = await buildFrozenHbarTransfer(session.accountId, toAccount, tinybars);
  const sent = await session.executeTransaction(frozen.bytes);
  return { transactionId: sent.transactionId || frozen.transactionId };
}

function netTinybars(
  transfers: Array<{ account: string; tinybars: bigint }>,
  account: string,
): bigint {
  let total = 0n;
  for (const transfer of transfers) {
    if (transfer.account === account) total += transfer.tinybars;
  }
  return total;
}

export function paymentMatchesTransfer(
  transaction: {
    result: string | null;
    transfers: Array<{ account: string; tinybars: bigint }>;
  },
  from: string,
  to: string,
  tinybars: bigint,
): boolean {
  if (transaction.result !== "SUCCESS") return false;
  return netTinybars(transaction.transfers, from) <= -tinybars && netTinybars(transaction.transfers, to) === tinybars;
}

export function compareConsensusTimestamp(left: string, right: string): number {
  const [ls, ln = "0"] = left.split(".");
  const [rs, rn = "0"] = right.split(".");
  const seconds = BigInt(ls ?? "0") - BigInt(rs ?? "0");
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  const nanos = ln.padStart(9, "0");
  const other = rn.padStart(9, "0");
  if (nanos < other) return -1;
  if (nanos > other) return 1;
  return 0;
}

export function receiptPredatesThread(receiptTimestamp: string | null, threadStart: string | null): boolean {
  if (!receiptTimestamp || !threadStart) return true;
  return compareConsensusTimestamp(receiptTimestamp, threadStart) < 0;
}
