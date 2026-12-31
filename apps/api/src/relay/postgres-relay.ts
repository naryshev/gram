import { and, asc, eq, gt, sql } from "drizzle-orm";
import { splitChunks, type AccountKey, type RawChunk } from "@gram/ledger";
import { MAX_CHUNKS, type Bytes, type TopicId } from "@gram/protocol";
import type { DbExecutor } from "../db/client.js";
import { hcsCache, relayState, relayTopics } from "../db/schema.js";
import { fetchMirrorAccountKey } from "./mirror-account.js";
import type { HcsRelay, SubmitResult } from "./types.js";

export class RelayTopicNotFoundError extends Error {
  readonly topicId: string;

  constructor(topicId: string) {
    super(`topic ${topicId} not found`);
    this.name = "RelayTopicNotFoundError";
    this.topicId = topicId;
  }
}

export interface PostgresMessageRelayOptions {
  mirrorUrl: string;
  lookupAccountKey?: (account: string) => Promise<AccountKey>;
}

function consensusTimestampNow(date = new Date()): string {
  const millis = date.getTime();
  const seconds = Math.floor(millis / 1000);
  const nanos = (millis % 1000) * 1_000_000;
  return `${seconds}.${String(nanos).padStart(9, "0")}`;
}

function asRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && typeof result === "object" && "rows" in result) {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) return rows as T[];
  }
  return [];
}

function asNumber(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error("postgres relay returned a non-integer sequence");
  }
  return parsed;
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if ("code" in current && (current as { code?: string }).code === "23505") return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

export class PostgresMessageRelay implements HcsRelay {
  readonly persistsToCache = true;
  private readonly db: DbExecutor;
  private readonly mirrorUrl: string;
  private readonly lookupAccountKey: ((account: string) => Promise<AccountKey>) | undefined;

  constructor(db: DbExecutor, options: PostgresMessageRelayOptions) {
    this.db = db;
    this.mirrorUrl = options.mirrorUrl;
    this.lookupAccountKey = options.lookupAccountKey;
  }

  withDb(db: DbExecutor): HcsRelay {
    return new PostgresMessageRelay(db, {
      mirrorUrl: this.mirrorUrl,
      ...(this.lookupAccountKey ? { lookupAccountKey: this.lookupAccountKey } : {}),
    });
  }

  async createTopic(options: {
    memo: string;
    submitKey?: boolean;
    adminKey?: boolean;
  }): Promise<TopicId> {
    return this.insertTopic(options.memo, false);
  }

  async ensureDirectoryTopic(configured: string | null): Promise<TopicId> {
    const saved = configured ?? (await this.readSavedDirectoryTopic());
    if (saved) {
      await this.materializeTopic(saved, { memo: "gram/1 dir", isDirectory: true });
      await this.persistDirectoryState(saved);
      return saved;
    }

    try {
      const created = await this.insertTopic("gram/1 dir", true);
      await this.persistDirectoryState(created);
      return created;
    } catch (error) {
      const raced = await this.readSavedDirectoryTopic();
      if (raced) return raced;
      throw error;
    }
  }

  async submit(
    topicId: TopicId,
    payload: Bytes,
    options?: { maxChunks?: number },
  ): Promise<SubmitResult> {
    const parts = splitChunks(payload, { maxChunks: options?.maxChunks ?? MAX_CHUNKS });
    const consensusTimestamp = consensusTimestampNow();
    const initialTransactionId = `postgres@${consensusTimestamp}:${crypto.randomUUID()}`;

    return this.db.transaction(async (tx) => {
      const updated = asRows<{ next_seq: unknown }>(
        await tx.execute(sql`
          UPDATE relay_topics
          SET next_seq = next_seq + ${parts.length}
          WHERE topic_id = ${topicId}
          RETURNING next_seq
        `),
      );
      const lastSeqRaw = updated[0]?.next_seq;
      if (lastSeqRaw === undefined) {
        throw new RelayTopicNotFoundError(topicId);
      }
      const lastSeq = asNumber(lastSeqRaw);
      const firstSeq = lastSeq - parts.length + 1;
      await tx.insert(hcsCache).values(
        parts.map((chunk, index) => ({
          topicId,
          sequence: firstSeq + index,
          consensusTs: consensusTimestamp,
          payload: chunk,
          initialTransactionId,
          chunkNumber: index + 1,
          chunkTotal: parts.length,
          payerAccountId: null,
        })),
      );
      return { firstSeq, lastSeq, consensusTimestamp };
    });
  }

  async getChunks(
    topicId: TopicId,
    options?: { afterSequence?: number; limit?: number },
  ): Promise<RawChunk[]> {
    const topic = await this.db
      .select({ topicId: relayTopics.topicId })
      .from(relayTopics)
      .where(eq(relayTopics.topicId, topicId))
      .limit(1);
    if (!topic[0]) throw new RelayTopicNotFoundError(topicId);

    const after = options?.afterSequence ?? 0;
    const limit = options?.limit ?? 100;
    const rows = await this.db
      .select()
      .from(hcsCache)
      .where(and(eq(hcsCache.topicId, topicId), gt(hcsCache.sequence, after)))
      .orderBy(asc(hcsCache.sequence))
      .limit(limit);
    return rows.map((row) => ({
      topicId: row.topicId,
      sequenceNumber: row.sequence,
      consensusTimestamp: row.consensusTs,
      payload: row.payload,
      payerAccountId: row.payerAccountId ?? undefined,
      initialTransactionId: row.initialTransactionId || `${row.topicId}:${row.sequence}`,
      chunkNumber: row.chunkNumber,
      chunkTotal: row.chunkTotal,
    }));
  }

  async getAccountKey(account: string): Promise<AccountKey> {
    if (this.lookupAccountKey) return this.lookupAccountKey(account);
    return fetchMirrorAccountKey(this.mirrorUrl, account);
  }

  async close(): Promise<void> {
    return;
  }

  private async readSavedDirectoryTopic(): Promise<string | null> {
    const flagged = await this.db
      .select({ topicId: relayTopics.topicId })
      .from(relayTopics)
      .where(eq(relayTopics.isDirectory, true))
      .limit(1);
    if (flagged[0]) return flagged[0].topicId;
    const state = await this.db
      .select({ value: relayState.value })
      .from(relayState)
      .where(eq(relayState.key, "directory_topic"))
      .limit(1);
    return state[0]?.value ?? null;
  }

  private async persistDirectoryState(topicId: string): Promise<void> {
    await this.db
      .insert(relayState)
      .values({ key: "directory_topic", value: topicId })
      .onConflictDoUpdate({ target: relayState.key, set: { value: topicId } });
  }

  private async maxCachedSequence(topicId: string): Promise<number> {
    const rows = asRows<{ max_seq: unknown }>(
      await this.db.execute(sql`
        SELECT COALESCE(MAX(sequence), 0) AS max_seq
        FROM hcs_cache
        WHERE topic_id = ${topicId}
      `),
    );
    return asNumber(rows[0]?.max_seq ?? 0);
  }

  private async materializeTopic(
    topicId: string,
    options: { memo: string; isDirectory: boolean },
  ): Promise<void> {
    const nextSeq = await this.maxCachedSequence(topicId);
    await this.db
      .insert(relayTopics)
      .values({
        topicId,
        memo: options.memo,
        nextSeq,
        isDirectory: false,
      })
      .onConflictDoUpdate({
        target: relayTopics.topicId,
        set: {
          nextSeq: sql`GREATEST(${relayTopics.nextSeq}, ${nextSeq})`,
        },
      });
    if (!options.isDirectory) return;
    await this.db.transaction(async (tx) => {
      await tx
        .update(relayTopics)
        .set({ isDirectory: false })
        .where(and(eq(relayTopics.isDirectory, true), sql`${relayTopics.topicId} <> ${topicId}`));
      await tx
        .update(relayTopics)
        .set({ isDirectory: true })
        .where(eq(relayTopics.topicId, topicId));
    });
  }

  private async insertTopic(memo: string, isDirectory: boolean): Promise<TopicId> {
    for (let attempt = 0; attempt < 32; attempt++) {
      const allocated = asRows<{ num: unknown }>(
        await this.db.execute(sql`SELECT nextval('relay_topic_num_seq') AS num`),
      );
      const num = allocated[0]?.num;
      if (num === undefined) throw new Error("failed to allocate relay topic id");
      const topicId = `0.0.${String(num)}`;
      try {
        await this.db.insert(relayTopics).values({
          topicId,
          memo,
          nextSeq: 0,
          isDirectory,
        });
        return topicId;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    throw new Error("failed to allocate a unique relay topic id");
  }
}
