import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  CHAT_STATE_MAX_THREADS,
  ClientSettingsSchema,
  ErrorCode,
  type ChatStateResponse,
  type ChatThreadState,
  type ChatThreadStatePatch,
  type ClientSettings,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { accountChatThreads, accountClientSettings, accounts, acl, conversations, hcsCache } from "../db/schema.js";
import { HttpError } from "../errors.js";

type ThreadRow = typeof accountChatThreads.$inferSelect;

function toThread(row: ThreadRow): ChatThreadState {
  return {
    threadKey: row.threadKey,
    hidden: row.hidden,
    clearedUpToSeq: Number(row.clearedUpToSeq),
    markedUnread: row.markedUnread,
    readUpTo: row.readUpTo,
    muted: row.muted,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function cleanSettings(raw: unknown): ClientSettings {
  const parsed = ClientSettingsSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : {};
}

async function lockAccount(tx: { execute: Database["execute"] }, account: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"gram:chat-state:" + account}))`);
}

/** Everything this account's devices need to render the same chat list. */
export async function getChatState(db: Database, account: string): Promise<ChatStateResponse> {
  const [threads, settingsRows, accountRows] = await Promise.all([
    db
      .select()
      .from(accountChatThreads)
      .where(eq(accountChatThreads.account, account))
      .orderBy(asc(accountChatThreads.threadKey))
      .limit(CHAT_STATE_MAX_THREADS),
    db
      .select({ settings: accountClientSettings.settings })
      .from(accountClientSettings)
      .where(eq(accountClientSettings.account, account))
      .limit(1),
    db
      .select({ enabled: accounts.readReceiptsEnabled, typingIndicators: accounts.typingIndicatorsEnabled })
      .from(accounts)
      .where(eq(accounts.account, account))
      .limit(1),
  ]);
  return {
    threads: threads.map(toThread),
    settings: cleanSettings(settingsRows[0]?.settings),
    readReceipts: accountRows[0]?.enabled ?? true,
    typingIndicators: accountRows[0]?.typingIndicators ?? true,
  };
}

/**
 * Merge a patch into one thread of this account. clearedUpToSeq only moves forward,
 * so a stale device cannot bring cleared messages back.
 */
export async function updateChatThreadState(
  db: Database,
  account: string,
  threadKey: string,
  patch: ChatThreadStatePatch,
): Promise<ChatThreadState> {
  return db.transaction(async (tx) => {
    await lockAccount(tx as unknown as { execute: Database["execute"] }, account);
    const existing = await tx
      .select()
      .from(accountChatThreads)
      .where(and(eq(accountChatThreads.account, account), eq(accountChatThreads.threadKey, threadKey)))
      .limit(1);
    if ((patch.clearedUpToSeq ?? 0) > 0) {
      // Same authority as read receipts: MAX(hcs_cache.sequence) for a conversation
      // the caller belongs to. Missing or inaccessible threads have no known head.
      const identity = threadKey.startsWith("group:")
        ? eq(conversations.id, threadKey.slice("group:".length))
        : eq(
            conversations.dmPairKey,
            account < threadKey ? account + ":" + threadKey : threadKey + ":" + account,
          );
      const conv = await tx
        .select({ topicId: conversations.topicId })
        .from(acl)
        .innerJoin(conversations, eq(conversations.id, acl.conversationId))
        .where(and(identity, eq(acl.account, account), isNull(conversations.hiddenAt)))
        .limit(1);
      const topicId = conv[0]?.topicId;
      const headRows = topicId
        ? await tx
            .select({ head: sql<string | number | null>`MAX(${hcsCache.sequence})` })
            .from(hcsCache)
            .where(eq(hcsCache.topicId, topicId))
        : [];
      const head = headRows[0]?.head;
      if (head === null || head === undefined) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "conversation head is unknown");
      }
      if (patch.clearedUpToSeq! > Number(head)) {
        throw new HttpError(400, ErrorCode.INVALID_REQUEST, "clear sequence is ahead of the conversation");
      }
    }
    if (!existing[0]) {
      const counted = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(accountChatThreads)
        .where(eq(accountChatThreads.account, account));
      if (Number(counted[0]?.count ?? 0) >= CHAT_STATE_MAX_THREADS) {
        throw new HttpError(409, ErrorCode.CONFLICT, "chat state limit reached");
      }
    }
    const now = new Date();
    const previous = existing[0];
    const hidden = patch.hidden ?? previous?.hidden ?? false;
    const wasHidden = previous?.hidden ?? false;
    const values = {
      hidden,
      hiddenAt: hidden ? (hidden !== wasHidden || !previous?.hiddenAt ? now : previous.hiddenAt) : null,
      clearedUpToSeq: Math.max(Number(previous?.clearedUpToSeq ?? 0), patch.clearedUpToSeq ?? 0),
      markedUnread: patch.markedUnread ?? previous?.markedUnread ?? false,
      readUpTo:
        patch.readUpTo != null
          ? Math.max(previous?.readUpTo ?? 0, patch.readUpTo)
          : (previous?.readUpTo ?? null),
      muted: patch.muted !== undefined ? patch.muted : (previous?.muted ?? null),
      updatedAt: now,
    };
    const [row] = await tx
      .insert(accountChatThreads)
      .values({ account, threadKey, ...values })
      .onConflictDoUpdate({
        target: [accountChatThreads.account, accountChatThreads.threadKey],
        set: {
            ...values,
            readUpTo: sql`GREATEST(${accountChatThreads.readUpTo}, excluded.read_up_to)`,
          },
      })
      .returning();
    return toThread(row!);
  });
}

export async function updateClientSettings(
  db: Database,
  account: string,
  patch: ClientSettings,
): Promise<ClientSettings> {
  const safe = ClientSettingsSchema.parse(patch);
  return db.transaction(async (tx) => {
    await lockAccount(tx as unknown as { execute: Database["execute"] }, account);
    const rows = await tx
      .select({ settings: accountClientSettings.settings })
      .from(accountClientSettings)
      .where(eq(accountClientSettings.account, account))
      .limit(1);
    const next = ClientSettingsSchema.parse({ ...cleanSettings(rows[0]?.settings), ...safe });
    const now = new Date();
    await tx
      .insert(accountClientSettings)
      .values({ account, settings: next, updatedAt: now })
      .onConflictDoUpdate({
        target: accountClientSettings.account,
        set: { settings: next, updatedAt: now },
      });
    return next;
  });
}
