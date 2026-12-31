import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  ErrorCode,
  type ConversationReceipt,
  type ConversationReceiptAckRequest,
  type ConversationReceiptAckResponse,
  type ConversationReceiptsListResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { acl, conversationReceipts, conversations } from "../db/schema.js";
import { HttpError } from "../errors.js";
import type { ApiRuntime } from "../runtime.js";

const NOT_FOUND_MESSAGE = "conversation not found";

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
    throw new HttpError(404, ErrorCode.NOT_FOUND, NOT_FOUND_MESSAGE);
  }
  return rows[0];
}

function toReceipt(row: {
  account: string;
  deliveredSeq: number;
  seenSeq: number;
  opaqueMarker: string | null;
  updatedAt: Date;
}): ConversationReceipt {
  return {
    account: row.account,
    deliveredSeq: Number(row.deliveredSeq),
    seenSeq: Number(row.seenSeq),
    ...(row.opaqueMarker !== null ? { opaqueMarker: row.opaqueMarker } : {}),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getConversationReceipts(
  db: Database,
  conversationId: string,
  callerAccount: string,
): Promise<ConversationReceiptsListResponse> {
  const conv = await requireMemberConversation(db, conversationId, callerAccount);
  const rows = await db
    .select({
      account: conversationReceipts.account,
      deliveredSeq: conversationReceipts.deliveredSeq,
      seenSeq: conversationReceipts.seenSeq,
      opaqueMarker: conversationReceipts.opaqueMarker,
      updatedAt: conversationReceipts.updatedAt,
    })
    .from(conversationReceipts)
    .innerJoin(
      acl,
      and(
        eq(acl.conversationId, conversationReceipts.conversationId),
        eq(acl.account, conversationReceipts.account),
      ),
    )
    .where(eq(conversationReceipts.conversationId, conv.id))
    .orderBy(asc(conversationReceipts.account));

  return {
    conversationId: conv.id,
    topicId: conv.topicId,
    receipts: rows.map(toReceipt),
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
  const incomingSeen = input.seenSeq ?? 0;
  // Seeing a message implies it was delivered.
  const incomingDelivered = Math.max(input.deliveredSeq ?? 0, incomingSeen);
  const hasOpaque = input.opaqueMarker !== undefined;
  const opaqueValue = input.opaqueMarker ?? null;

  const updated = await db
    .insert(conversationReceipts)
    .values({
      conversationId: conv.id,
      account: callerAccount,
      deliveredSeq: incomingDelivered,
      seenSeq: incomingSeen,
      opaqueMarker: opaqueValue,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [conversationReceipts.conversationId, conversationReceipts.account],
      set: {
        deliveredSeq: sql`GREATEST(${conversationReceipts.deliveredSeq}, ${incomingDelivered})`,
        seenSeq: sql`GREATEST(${conversationReceipts.seenSeq}, ${incomingSeen})`,
        ...(hasOpaque ? { opaqueMarker: opaqueValue } : {}),
        updatedAt: sql`NOW()`,
      },
    })
    .returning({
      account: conversationReceipts.account,
      deliveredSeq: conversationReceipts.deliveredSeq,
      seenSeq: conversationReceipts.seenSeq,
      opaqueMarker: conversationReceipts.opaqueMarker,
      updatedAt: conversationReceipts.updatedAt,
    });

  const receipt = toReceipt(updated[0]!);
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

  return {
    conversationId: conv.id,
    topicId: conv.topicId,
    receipt,
  };
}
