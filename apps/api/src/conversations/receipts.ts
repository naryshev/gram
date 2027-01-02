import { and, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  ErrorCode,
  type ConversationReceipt,
  type ConversationReceiptAckRequest,
  type ConversationReceiptAckResponse,
  type ConversationReceiptsListResponse,
  type ReadReceiptsSettings,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { accounts, acl, conversationReceipts, conversations, hcsCache } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";

const notFound = () => new HttpError(404, ErrorCode.NOT_FOUND, "conversation not found");

function pgCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

async function requireMemberConversation(
  db: Database,
  conversationId: string,
  account: string,
): Promise<{ id: string; topicId: string }> {
  const rows = await db
    .select({
      id: conversations.id,
      topicId: conversations.topicId,
    })
    .from(acl)
    .innerJoin(conversations, eq(conversations.id, acl.conversationId))
    .where(
      and(
        eq(acl.conversationId, conversationId),
        eq(acl.account, account),
        isNull(conversations.hiddenAt),
      ),
    )
    .limit(1);
  if (!rows[0]) {
    // Identical 404 for nonexistent, hidden, and non-member conversations.
    throw notFound();
  }
  return rows[0];
}

interface ReceiptRow {
  account: string;
  deliveredSeq: number;
  seenSeq: number | null;
  opaqueMarker: string | null;
  updatedAt: Date;
}

function minuteNow(): Date {
  return new Date(Math.floor(Date.now() / 60_000) * 60_000);
}

function toReceipt(row: ReceiptRow, showSeen: boolean): ConversationReceipt {
  const visible = showSeen && row.seenSeq !== null;
  return {
    account: row.account,
    deliveredSeq: Number(row.deliveredSeq),
    seenSeq: visible ? Number(row.seenSeq) : null,
    ...(visible && row.opaqueMarker !== null ? { opaqueMarker: row.opaqueMarker } : {}),
    updatedAt: new Date(Math.floor(row.updatedAt.getTime() / 60_000) * 60_000).toISOString(),
  };
}

const receiptColumns = {
  account: conversationReceipts.account,
  deliveredSeq: conversationReceipts.deliveredSeq,
  seenSeq: conversationReceipts.seenSeq,
  opaqueMarker: conversationReceipts.opaqueMarker,
  updatedAt: conversationReceipts.updatedAt,
};

export async function getConversationReceipts(
  db: Database,
  conversationId: string,
  callerAccount: string,
): Promise<ConversationReceiptsListResponse> {
  const conv = await requireMemberConversation(db, conversationId, callerAccount);
  const author = alias(accounts, "receipt_author");
  const viewer = alias(accounts, "receipt_viewer");
  const rows = await db
    .select({
      ...receiptColumns,
      authorEnabled: author.readReceiptsEnabled,
      viewerEnabled: viewer.readReceiptsEnabled,
    })
    .from(conversationReceipts)
    .innerJoin(
      acl,
      and(
        eq(acl.conversationId, conversationReceipts.conversationId),
        eq(acl.account, conversationReceipts.account),
      ),
    )
    .leftJoin(author, eq(author.account, conversationReceipts.account))
    .leftJoin(viewer, eq(viewer.account, callerAccount))
    .where(eq(conversationReceipts.conversationId, conv.id))
    .orderBy(conversationReceipts.account);

  return {
    conversationId: conv.id,
    topicId: conv.topicId,
    receipts: rows.map((row) =>
      toReceipt(row, row.authorEnabled === true && row.viewerEnabled === true),
    ),
  };
}

export async function ackConversationReceipt(
  db: Database,
  runtime: ApiRuntime,
  conversationId: string,
  callerAccount: string,
  input: ConversationReceiptAckRequest,
): Promise<ConversationReceiptAckResponse> {
  const conv = await requireMemberConversation(db, conversationId, callerAccount);

  let result: { receipt: ConversationReceipt; changed: boolean };
  try {
    result = await db.transaction(async (tx) => {
      // Privacy changes lock the account row FOR UPDATE, so an ack cannot restore cleared reads.
      const privacy = await tx
        .select({ enabled: accounts.readReceiptsEnabled })
        .from(accounts)
        .where(eq(accounts.account, callerAccount))
        .limit(1)
        .for("share");
      const enabled = privacy[0]?.enabled === true;

      // Membership changes lock the conversation first. Take a compatible key-share lock
      // before the ACL row so inserts and removals follow the same order.
      await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, conv.id))
        .for("key share");

      const member = await tx
        .select({ account: acl.account, hiddenAt: conversations.hiddenAt })
        .from(acl)
        .innerJoin(conversations, eq(conversations.id, acl.conversationId))
        .where(and(eq(acl.conversationId, conv.id), eq(acl.account, callerAccount)))
        .limit(1)
        .for("share", { of: acl });
      if (!member[0] || member[0].hiddenAt !== null) throw notFound();

      // When read receipts are off, ignore read markers entirely.
      const seen = enabled ? input.seenSeq : undefined;
      const hasOpaque = enabled && input.opaqueMarker !== undefined;
      const opaqueValue = enabled ? (input.opaqueMarker ?? null) : null;

      if (!enabled && input.deliveredSeq === undefined) {
        const existing = await tx
          .select(receiptColumns)
          .from(conversationReceipts)
          .where(
            and(
              eq(conversationReceipts.conversationId, conv.id),
              eq(conversationReceipts.account, callerAccount),
            ),
          )
          .limit(1);
        const row: ReceiptRow = existing[0] ?? {
          account: callerAccount,
          deliveredSeq: 0,
          seenSeq: null,
          opaqueMarker: null,
          updatedAt: minuteNow(),
        };
        return { receipt: toReceipt(row, false), changed: false };
      }

      // An accepted seen marker implies delivery.
      const incomingDelivered = Math.max(input.deliveredSeq ?? 0, seen ?? 0);
      if (incomingDelivered > 0) {
        const headRows = await tx
          .select({ head: sql<string | number>`COALESCE(MAX(${hcsCache.sequence}), 0)` })
          .from(hcsCache)
          .where(eq(hcsCache.topicId, conv.topicId));
        const head = Number(headRows[0]?.head ?? 0);
        if (incomingDelivered > head) {
          throw new HttpError(
            400,
            ErrorCode.INVALID_REQUEST,
            "receipt sequence is ahead of the conversation",
          );
        }
      }

      const updated = await tx
        .insert(conversationReceipts)
        .values({
          conversationId: conv.id,
          account: callerAccount,
          deliveredSeq: incomingDelivered,
          seenSeq: enabled ? (seen ?? 0) : null,
          opaqueMarker: opaqueValue,
          updatedAt: minuteNow(),
        })
        .onConflictDoUpdate({
          target: [conversationReceipts.conversationId, conversationReceipts.account],
          set: {
            deliveredSeq: sql`GREATEST(${conversationReceipts.deliveredSeq}, ${incomingDelivered})`,
            seenSeq: enabled
              ? sql`GREATEST(COALESCE(${conversationReceipts.seenSeq}, 0), ${seen ?? 0})`
              : null,
            ...(hasOpaque || !enabled ? { opaqueMarker: opaqueValue } : {}),
            updatedAt: sql`date_trunc('minute', NOW())`,
          },
        })
        .returning(receiptColumns);

      return { receipt: toReceipt(updated[0]!, enabled), changed: true };
    });
  } catch (error) {
    // The composite FK cascades receipt deletion when the ACL row is removed.
    if (error instanceof HttpError) throw error;
    if (pgCode(error) === "23503") throw notFound();
    throw error;
  }

  const receipt = result.receipt;
  if (result.changed) {
    runtime.hub.publishReceipt({
      type: "receipt",
      conversationId: conv.id,
      topicId: conv.topicId,
      account: receipt.account,
      deliveredSeq: receipt.deliveredSeq,
      seenSeq: receipt.seenSeq,
      ...(receipt.opaqueMarker !== undefined ? { opaqueMarker: receipt.opaqueMarker } : {}),
      updatedAt: receipt.updatedAt,
    });
  }

  return { conversationId: conv.id, topicId: conv.topicId, receipt };
}

export async function getReadReceiptsSettings(
  db: Database,
  account: string,
): Promise<ReadReceiptsSettings> {
  const rows = await db
    .select({ enabled: accounts.readReceiptsEnabled })
    .from(accounts)
    .where(eq(accounts.account, account))
    .limit(1);
  if (!rows[0]) throw new HttpError(404, ErrorCode.NOT_FOUND, "account not found");
  return { readReceipts: rows[0].enabled };
}

const settingsQueues = new WeakMap<ApiRuntime, Map<string, Promise<unknown>>>();

export async function updateReadReceiptsSettings(
  db: Database,
  runtime: ApiRuntime,
  account: string,
  input: ReadReceiptsSettings,
): Promise<ReadReceiptsSettings> {
  // Keep the hub's privacy state in the same order as committed changes.
  let queues = settingsQueues.get(runtime);
  if (!queues) {
    queues = new Map();
    settingsQueues.set(runtime, queues);
  }
  const previous = queues.get(account) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      // Fail closed for realtime events while the change is being committed.
      if (!input.readReceipts) runtime.hub.setAccountReadReceipts(account, false);
      try {
        await db.transaction(async (tx) => {
          const updated = await tx
            .update(accounts)
            .set({ readReceiptsEnabled: input.readReceipts })
            .where(eq(accounts.account, account))
            .returning({ account: accounts.account });
          if (!updated[0]) throw new HttpError(404, ErrorCode.NOT_FOUND, "account not found");
          if (!input.readReceipts) {
            await tx
              .update(conversationReceipts)
              .set({ seenSeq: null, opaqueMarker: null })
              .where(eq(conversationReceipts.account, account));
          }
        });
      } catch (error) {
        // Reload the durable setting if the transaction failed.
        try {
          const current = await getReadReceiptsSettings(db, account);
          runtime.hub.setAccountReadReceipts(account, current.readReceipts);
        } catch {
          runtime.hub.setAccountReadReceipts(account, false);
        }
        throw error;
      }
      runtime.hub.setAccountReadReceipts(account, input.readReceipts);
      return { readReceipts: input.readReceipts };
    });
  queues.set(account, run);
  try {
    return await run;
  } finally {
    if (queues.get(account) === run) queues.delete(account);
  }
}
