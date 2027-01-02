import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type {
  ConversationPendingMember,
  ConversationSummary,
  ConversationsListResponse,
} from "@gram/api-client";
import type { Database } from "../db/client.js";
import { acl, channels, conversationPendingMembers, conversations } from "../db/schema.js";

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
      serverId: conversations.serverId,
      isAnnouncement: conversations.isAnnouncement,
      name: conversations.name,
      avatarHash: sql<string | null>`CASE WHEN conversations.avatar IS NULL THEN NULL ELSE substr(encode(sha256(convert_to(conversations.avatar, 'UTF8')), 'hex'), 1, 16) END`,
      createdAt: conversations.createdAt,
      role: acl.role,
    })
    .from(acl)
    .innerJoin(conversations, eq(conversations.id, acl.conversationId))
    .where(and(eq(acl.account, account), isNull(conversations.hiddenAt)));

  if (mine.length === 0) return { conversations: [] };

  const ids = mine.map((row) => row.id);
  // Pending invites (and who sent them) are visible only to owners and admins.
  const managedIds = mine
    .filter((row) => row.role === "owner" || row.role === "admin")
    .map((row) => row.id);
  const topicIds = mine.map((row) => row.topicId);
  const channelIds = mine
    .map((row) => row.channelId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  // Batched lookups (no per-conversation queries).
  const [memberRows, pendingRows, latestRows, channelRows] = await Promise.all([
    db
      .select({ conversationId: acl.conversationId, account: acl.account })
      .from(acl)
      .where(inArray(acl.conversationId, ids))
      .orderBy(asc(acl.conversationId)),
    managedIds.length > 0
      ? db
        .select({
          conversationId: conversationPendingMembers.conversationId,
          account: conversationPendingMembers.account,
          invitedBy: conversationPendingMembers.invitedBy,
          createdAt: conversationPendingMembers.createdAt,
        })
        .from(conversationPendingMembers)
        .where(inArray(conversationPendingMembers.conversationId, managedIds))
        .orderBy(
          asc(conversationPendingMembers.conversationId),
          asc(conversationPendingMembers.createdAt),
          asc(conversationPendingMembers.account),
        )
      : Promise.resolve([]),
    db.execute(sql`
      SELECT t.topic_id,
             (SELECT count(*)::int FROM hcs_cache h WHERE h.topic_id = t.topic_id) AS message_count,
             (SELECT h.consensus_ts FROM hcs_cache h WHERE h.topic_id = t.topic_id ORDER BY h.sequence DESC LIMIT 1) AS consensus_ts
      FROM (VALUES ${sql.join(topicIds.map((id) => sql`(${id})`), sql`, `)}) AS t(topic_id)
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

  const pendingByConversation = new Map<string, ConversationPendingMember[]>();
  for (const row of pendingRows) {
    const list = pendingByConversation.get(row.conversationId) ?? [];
    list.push({
      account: row.account,
      invitedBy: row.invitedBy,
      createdAt: row.createdAt.toISOString(),
    });
    pendingByConversation.set(row.conversationId, list);
  }

  type LatestRow = { topic_id: string; message_count: number | string; consensus_ts: string | null };
  const activityByTopic = new Map<string, { count: number; latest: Date | null }>();
  const latestResult: unknown = latestRows;
  const latestList: LatestRow[] = Array.isArray(latestResult)
    ? (latestResult as LatestRow[])
    : ((latestResult as { rows?: LatestRow[] }).rows ?? []);
  for (const row of latestList) {
    const count = Number(row.message_count ?? 0);
    const date = row.consensus_ts ? consensusTimestampToDate(row.consensus_ts) : null;
    activityByTopic.set(row.topic_id, {
      count: Number.isFinite(count) && count > 0 ? count : 0,
      latest: date,
    });
  }

  const channelNames = new Map(channelRows.map((row) => [row.id, row.name]));

  const summaries = mine.map((row) => {
    const created = row.createdAt;
    const activity = activityByTopic.get(row.topicId);
    const latest = activity?.latest ?? null;
    const messageCount = activity?.count ?? 0;
    const updated = latest && latest.getTime() > created.getTime() ? latest : created;
    const members = [...(membersByConversation.get(row.id) ?? [])].sort(compareAccounts);
    const name = row.name ?? (row.channelId ? (channelNames.get(row.channelId) ?? null) : null);
    return {
      summary: {
        id: row.id,
        kind: normalizeKind(row.kind),
        topicId: row.topicId,
        name,
        avatarHash: row.avatarHash ?? null,
        role: normalizeRole(row.role),
        members,
        pendingMembers:
          row.role === "owner" || row.role === "admin"
            ? (pendingByConversation.get(row.id) ?? [])
            : [],
        createdAt: created.toISOString(),
        updatedAt: updated.toISOString(),
        messageCount,
        lastMessageAt: latest ? latest.toISOString() : null,
        serverId: row.serverId ?? null,
        isAnnouncement: row.isAnnouncement,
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
