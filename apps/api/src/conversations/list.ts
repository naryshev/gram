import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { ConversationSummary, ConversationsListResponse } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { acl, channels, conversations } from "../db/schema.js";

type Kind = ConversationSummary["kind"];
type Role = ConversationSummary["role"];

function normalizeKind(kind: string): Kind {
  return kind === "dm" || kind === "channel" ? kind : "group";
}

function normalizeRole(role: string): Role {
  return role === "owner" || role === "admin" ? role : "member";
}

/** Hedera consensus timestamp "seconds.nanos" -> Date, or null if malformed. */
export function consensusTimestampToDate(value: string): Date | null {
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(value);
  if (!match) return null;
  const seconds = Number(match[1]);
  const millis = match[2] ? Math.floor(Number(match[2].padEnd(9, "0")) / 1_000_000) : 0;
  const date = new Date(seconds * 1000 + millis);
  return Number.isNaN(date.getTime()) ? null : date;
}

function compareAccounts(a: string, b: string): number {
  const na = BigInt(a.slice(4));
  const nb = BigInt(b.slice(4));
  return na < nb ? -1 : na > nb ? 1 : 0;
}

/**
 * List every conversation the caller is on the ACL of. Membership is taken
 * strictly from the caller's own `acl` rows, so other accounts' conversations
 * are never returned.
 */
export async function listConversations(
  db: Database,
  account: string,
): Promise<ConversationsListResponse> {
  const mine = await db
    .select({
      id: conversations.id,
      topicId: conversations.topicId,
      kind: conversations.kind,
      channelId: conversations.channelId,
      createdAt: conversations.createdAt,
      role: acl.role,
    })
    .from(acl)
    .innerJoin(conversations, eq(conversations.id, acl.conversationId))
    .where(and(eq(acl.account, account), isNull(conversations.hiddenAt)));

  if (mine.length === 0) return { conversations: [] };

  const ids = mine.map((row) => row.id);
  const topicIds = mine.map((row) => row.topicId);
  const channelIds = mine
    .map((row) => row.channelId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  // Batched lookups (no per-conversation queries).
  const [memberRows, latestRows, channelRows] = await Promise.all([
    db
      .select({ conversationId: acl.conversationId, account: acl.account })
      .from(acl)
      .where(inArray(acl.conversationId, ids))
      .orderBy(asc(acl.conversationId)),
    db.execute(sql`
      SELECT topic_id, consensus_ts
      FROM (
        SELECT topic_id, consensus_ts,
               row_number() OVER (PARTITION BY topic_id ORDER BY sequence DESC) AS rn
        FROM hcs_cache
        WHERE topic_id IN (${sql.join(topicIds.map((id) => sql`${id}`), sql`, `)})
      ) latest
      WHERE rn = 1
    `),
    channelIds.length > 0
      ? db
          .select({ id: channels.id, name: channels.name })
          .from(channels)
          .where(inArray(channels.id, channelIds))
      : Promise.resolve([] as Array<{ id: string; name: string }>),
  ]);

  const membersByConversation = new Map<string, string[]>();
  for (const row of memberRows) {
    const list = membersByConversation.get(row.conversationId) ?? [];
    list.push(row.account);
    membersByConversation.set(row.conversationId, list);
  }

  type LatestRow = { topic_id: string; consensus_ts: string };
  const latestByTopic = new Map<string, Date>();
  const latestResult: unknown = latestRows;
  const latestList: LatestRow[] = Array.isArray(latestResult)
    ? (latestResult as LatestRow[])
    : ((latestResult as { rows?: LatestRow[] }).rows ?? []);
  for (const row of latestList) {
    const date = consensusTimestampToDate(row.consensus_ts);
    if (date) latestByTopic.set(row.topic_id, date);
  }

  const channelNames = new Map(channelRows.map((row) => [row.id, row.name]));

  const summaries = mine.map((row) => {
    const created = row.createdAt;
    const latest = latestByTopic.get(row.topicId);
    const updated = latest && latest.getTime() > created.getTime() ? latest : created;
    const members = [...(membersByConversation.get(row.id) ?? [])].sort(compareAccounts);
    const name = row.channelId ? (channelNames.get(row.channelId) ?? null) : null;
    return {
      summary: {
        id: row.id,
        kind: normalizeKind(row.kind),
        topicId: row.topicId,
        name,
        role: normalizeRole(row.role),
        members,
        createdAt: created.toISOString(),
        updatedAt: updated.toISOString(),
      } satisfies ConversationSummary,
      createdMs: created.getTime(),
      updatedMs: updated.getTime(),
    };
  });

  summaries.sort(
    (a, b) =>
      b.updatedMs - a.updatedMs ||
      b.createdMs - a.createdMs ||
      (a.summary.id < b.summary.id ? -1 : a.summary.id > b.summary.id ? 1 : 0),
  );

  return { conversations: summaries.map((entry) => entry.summary) };
}
