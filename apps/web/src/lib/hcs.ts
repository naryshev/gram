import type { Bytes, TopicId } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import type { HederaWalletSession } from "../adapters/hedera-session.js";
import type { MirrorClient } from "./mirror.js";

async function sdk() {
  await import("../polyfills.js");
  return import("@hiero-ledger/sdk");
}

async function freezeBytes(build: () => Promise<{ toBytes(): Uint8Array }>): Promise<Uint8Array> {
  const tx = await build();
  return tx.toBytes();
}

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

export async function transferHbar(
  session: HederaWalletSession,
  toAccount: string,
  tinybars: bigint,
): Promise<{ transactionId: string }> {
  const from = parseAccountId(session.accountId);
  const to = parseAccountId(toAccount);
  if (!from.ok) throw new Error(from.message);
  if (!to.ok) throw new Error(to.message);
  if (tinybars <= 0n) throw new Error("Enter an HBAR amount greater than zero.");
  const { Hbar, TransferTransaction } = await sdk();
  const amount = Hbar.fromTinybars(tinybars.toString());
  const debit = Hbar.fromTinybars((-tinybars).toString());
  const bytes = await freezeBytes(async () =>
    new TransferTransaction()
      .addHbarTransfer(from.accountId, debit)
      .addHbarTransfer(to.accountId, amount),
  );
  return session.executeTransaction(bytes);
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
  const sender = transaction.transfers.find((item) => item.account === from);
  const recipient = transaction.transfers.find((item) => item.account === to);
  return Boolean(sender && recipient && sender.tinybars <= -tinybars && recipient.tinybars === tinybars);
}
