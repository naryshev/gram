import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { CONVERSATION_NAME_MAX, ErrorCode, isAccountId } from "@gram/api-client";
import {
  EnvelopeKind,
  MAX_ENVELOPE_BYTES,
  decodeBase64Url,
  decodeEnvelope,
} from "@gram/protocol";
import type { Database, DbExecutor } from "../db/client.js";
import type { HcsRelay } from "./types.js";
import { acl, conversationPendingMembers, conversations, devices, idempotency, serverMembers } from "../db/schema.js";
import { validateConversationAvatar } from "../conversations/avatar.js";
import { HttpError } from "../errors.js";
import { randomNonce } from "../auth/crypto.js";
import {
  backfillTopic,
  encodeMessages,
  loadCachedChunks,
  persistSubmit,
  reassembleAfter,
} from "./cache.js";
import type { ApiRuntime } from "../runtime.js";
import { rateLimiter } from "../rate-limit.js";
import type { ApiConfig } from "../config.js";
import { requireServerAdmin } from "../invites/service.js";

export type TopicInfo =
  | { kind: "directory" }
  | { kind: "inbox"; account: string }
  | { kind: "conversation"; conversation: typeof conversations.$inferSelect }
  | { kind: "unknown" };

function decodeEnvelopeBytes(envelopeB64: string): Uint8Array {
  const bytes = decodeBase64Url(envelopeB64);
  if (!bytes) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "envelope must be unpadded base64url");
  if (bytes.length > MAX_ENVELOPE_BYTES) {
    throw new HttpError(413, ErrorCode.PAYLOAD_TOO_LARGE, "envelope exceeds 6144 bytes");
  }
  const decoded = decodeEnvelope(bytes);
  if (!decoded) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "envelope header is invalid");
  return bytes;
}

export async function topicKind(db: Database, runtime: ApiRuntime, topicId: string): Promise<TopicInfo> {
  if (topicId === runtime.directoryTopic) return { kind: "directory" };
  const inbox = await db.select().from(devices).where(eq(devices.inboxTopic, topicId)).limit(1);
  if (inbox[0]) return { kind: "inbox", account: inbox[0].account };
  const conv = await db.select().from(conversations).where(eq(conversations.topicId, topicId)).limit(1);
  if (conv[0]) return { kind: "conversation", conversation: conv[0] };
  return { kind: "unknown" };
}

export async function authorizeTopicAccess(
  db: Database,
  runtime: ApiRuntime,
  topicId: string,
  account: string,
): Promise<TopicInfo> {
  const info = await topicKind(db, runtime, topicId);
  if (info.kind === "unknown" || info.kind === "directory") {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "unknown topic");
  }
  if (info.kind === "inbox") {
    if (info.account !== account) {
      throw new HttpError(403, ErrorCode.FORBIDDEN, "inbox topic is not owned by this account");
    }
    return info;
  }
  const allowed = await db
    .select()
    .from(acl)
    .where(and(eq(acl.conversationId, info.conversation.id), eq(acl.account, account)))
    .limit(1);
  if (!allowed[0]) throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not on the conversation ACL");
  return info;
}

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Strip C0/C1 control characters and all Unicode format characters, collapse
 * whitespace runs, and enforce CONVERSATION_NAME_MAX. Returns null when empty.
 */
export function sanitizeConversationName(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  let cleaned = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) {
      cleaned += " ";
      continue;
    }
    if (/\p{Cf}/u.test(ch)) {
      continue;
    }
    cleaned += ch;
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  if (normalized.length > CONVERSATION_NAME_MAX) {
    throw new HttpError(
      400,
      ErrorCode.INVALID_REQUEST,
      `conversation name exceeds ${CONVERSATION_NAME_MAX} characters`,
    );
  }
  return normalized;
}

export function dmPairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
    if ("code" in current && (current as { code?: string }).code === "23505") return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

function assertAccountIds(values: Array<string | undefined>): void {
  for (const value of values) {
    if (value !== undefined && !isAccountId(value)) {
      throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
    }
  }
}

async function assertConversationMember(
  db: Database,
  conversationId: string,
  account: string,
): Promise<void> {
  const allowed = await db
    .select({ account: acl.account })
    .from(acl)
    .where(and(eq(acl.conversationId, conversationId), eq(acl.account, account)))
    .limit(1);
  if (!allowed[0]) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not on the conversation ACL");
  }
}

async function insertConversationWithAcl(
  db: Database,
  values: {
    id: string;
    topicId: string;
    kind: "dm" | "group" | "channel";
    createdBy: string;
    dmPairKey: string | null;
  },
  aclEntries: Array<{ account: string; role: "owner" | "member" }>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(conversations).values(values);
    for (const entry of aclEntries) {
      await tx
        .insert(acl)
        .values({ conversationId: values.id, account: entry.account, role: entry.role })
        .onConflictDoNothing();
    }
  });
}

export async function createSponsoredTopic(
  db: Database,
  runtime: ApiRuntime,
  account: string,
  input: { kind: "inbox" | "conversation" | "dm" | "group" | "channel"; peer?: string; members?: string[] },
) {
  assertAccountIds([input.peer, ...(input.members ?? [])]);
  const members = [...new Set(input.members ?? [])];
  const otherMembers = members.filter((member) => member !== account);
  const hasDistinctPeer = input.peer !== undefined && input.peer !== account;
  const isSelfConversation =
    (input.kind === "conversation" || input.kind === "dm") &&
    !hasDistinctPeer &&
    otherMembers.length === 0;

  if (isSelfConversation) {
    const selfPairKey = dmPairKey(account, account);
    const existing = await db
      .select({ id: conversations.id, topicId: conversations.topicId })
      .from(conversations)
      .where(eq(conversations.dmPairKey, selfPairKey))
      .limit(1);
    if (existing[0]) {
      await assertConversationMember(db, existing[0].id, account);
      return { topicId: existing[0].topicId, conversationId: existing[0].id, created: false };
    }
    const topicId = await runtime.relay.createTopic({
      memo: "gram/1 conv",
      submitKey: true,
      adminKey: true,
    });
    const conversationId = randomNonce();
    try {
      await insertConversationWithAcl(
        db,
        {
          id: conversationId,
          topicId,
          kind: "dm",
          createdBy: account,
          dmPairKey: selfPairKey,
        },
        [{ account, role: "owner" }],
      );
      return { topicId, conversationId, created: true };
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raced = await db
          .select({ id: conversations.id, topicId: conversations.topicId })
          .from(conversations)
          .where(eq(conversations.dmPairKey, selfPairKey))
          .limit(1);
        if (raced[0]) {
          await assertConversationMember(db, raced[0].id, account);
          return { topicId: raced[0].topicId, conversationId: raced[0].id, created: false };
        }
      }
      throw error;
    }
  }

  // Route two-party DM topic creation through createDm so dm_pair_key deduplication
  // and ACL membership checks cannot be bypassed via POST /v1/topics.
  if (input.kind === "dm" && hasDistinctPeer && input.peer) {
    return createDm(db, runtime, account, input.peer);
  }

  const memo =
    input.kind === "inbox" ? "gram/1 inbox" : input.kind === "conversation" ? "gram/1 conv" : "gram/1 conv";
  const topicId = await runtime.relay.createTopic({
    memo: input.kind === "inbox" ? "gram/1 inbox" : memo,
    submitKey: true,
    adminKey: true,
  });
  if (input.kind !== "inbox") {
    const conversationId = randomNonce();
    const aclEntries: Array<{ account: string; role: "owner" | "member" }> = [
      { account, role: "owner" },
    ];
    if (input.peer && input.peer !== account) {
      aclEntries.push({ account: input.peer, role: "member" });
    }
    for (const member of members) {
      if (member !== account) {
        aclEntries.push({ account: member, role: "member" });
      }
    }
    await insertConversationWithAcl(
      db,
      {
        id: conversationId,
        topicId,
        kind: input.kind === "dm" ? "dm" : input.kind === "channel" ? "channel" : "group",
        createdBy: account,
        dmPairKey: input.kind === "dm" && input.peer ? dmPairKey(account, input.peer) : null,
      },
      aclEntries,
    );
    return { topicId, conversationId, created: true };
  }
  return { topicId, created: true };
}

export async function createDm(db: Database, runtime: ApiRuntime, account: string, peer: string) {
  if (peer === account) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "cannot start a DM with yourself");
  }
  assertAccountIds([peer]);
  const pairKey = dmPairKey(account, peer);
  const existing = await db
    .select({ id: conversations.id, topicId: conversations.topicId })
    .from(conversations)
    .where(eq(conversations.dmPairKey, pairKey))
    .limit(1);
  if (existing[0]) {
    await assertConversationMember(db, existing[0].id, account);
    return { conversationId: existing[0].id, topicId: existing[0].topicId, created: false };
  }
  const topicId = await runtime.relay.createTopic({
    memo: "gram/1 conv",
    submitKey: true,
    adminKey: true,
  });
  const conversationId = randomNonce();
  try {
    await insertConversationWithAcl(
      db,
      {
        id: conversationId,
        topicId,
        kind: "dm",
        createdBy: account,
        dmPairKey: pairKey,
      },
      [
        { account, role: "owner" },
        { account: peer, role: "member" },
      ],
    );
    return {
      conversationId,
      topicId,
      created: true,
    };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const raced = await db
        .select({ id: conversations.id, topicId: conversations.topicId })
        .from(conversations)
        .where(eq(conversations.dmPairKey, pairKey))
        .limit(1);
      if (raced[0]) {
        await assertConversationMember(db, raced[0].id, account);
        return { conversationId: raced[0].id, topicId: raced[0].topicId, created: false };
      }
    }
    throw error;
  }
}

export async function createGroup(
  db: Database,
  runtime: ApiRuntime,
  account: string,
  members: string[] | undefined,
  serverId?: string,
  channelId?: string,
  rawName?: string,
) {
  const unique = [...new Set([account, ...(members ?? [])])];
  assertAccountIds(unique);
  if (unique.length > 500) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "groups are limited to 500 accounts");
  }
  if (channelId && !serverId) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "serverId is required when channelId is provided");
  }
  const sanitizedName = sanitizeConversationName(rawName);
  if (rawName !== undefined && !sanitizedName) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "conversation name cannot be empty");
  }
  if (serverId) {
    await requireServerAdmin(db, serverId, account);
  }
  const topicId = await runtime.relay.createTopic({
    memo: "gram/1 conv",
    submitKey: true,
    adminKey: true,
  });
  const conversationId = randomNonce();
  await db.transaction(async (tx) => {
    await tx.insert(conversations).values({
      id: conversationId,
      topicId,
      kind: serverId ? "channel" : "group",
      serverId: serverId ?? null,
      channelId: channelId ?? null,
      createdBy: account,
      name: sanitizedName,
    });
    for (const member of unique) {
      await tx.insert(acl).values({
        conversationId,
        account: member,
        role: member === account ? "owner" : "member",
      });
    }
  });
  return { conversationId, topicId };
}

export async function updateConversation(
  db: Database,
  conversationId: string,
  caller: string,
  patch: { name?: string; avatar?: string | null },
): Promise<{ conversationId: string; name: string | null; avatar: string | null }> {
  const deniedMessage = "only owners or admins may update a conversation";
  const membership = await db
    .select({ role: acl.role })
    .from(acl)
    .where(and(eq(acl.conversationId, conversationId), eq(acl.account, caller)))
    .limit(1);
  if (!membership[0] || (membership[0].role !== "owner" && membership[0].role !== "admin")) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, deniedMessage);
  }
  const existing = await db
    .select({ id: conversations.id, kind: conversations.kind, hiddenAt: conversations.hiddenAt })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  if (!existing[0] || existing[0].hiddenAt) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, deniedMessage);
  }
  if (existing[0].kind === "dm") {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "cannot update a DM");
  }
  const setValues: { name?: string; avatar?: string | null } = {};
  if (patch.name !== undefined) {
    const sanitized = sanitizeConversationName(patch.name);
    if (!sanitized) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "conversation name cannot be empty");
    }
    setValues.name = sanitized;
  }
  if (patch.avatar !== undefined) {
    setValues.avatar = validateConversationAvatar(patch.avatar);
  }
  if (Object.keys(setValues).length === 0) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "must provide at least one of name or avatar");
  }
  const updated = await db
    .update(conversations)
    .set(setValues)
    .where(and(eq(conversations.id, conversationId), isNull(conversations.hiddenAt)))
    .returning({ id: conversations.id, name: conversations.name, avatar: conversations.avatar });
  if (updated.length === 0) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, deniedMessage);
  }
  return {
    conversationId,
    name: updated[0]!.name ?? null,
    avatar: updated[0]!.avatar ?? null,
  };
}

type SubmitResponse = {
  firstSeq: number;
  lastSeq: number;
  consensusTimestamp: string;
  topicId: string;
};

async function waitForIdempotentResponse(
  db: Database,
  account: string,
  topicId: string,
  key: string,
): Promise<SubmitResponse> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const rows = await db
      .select()
      .from(idempotency)
      .where(
        and(eq(idempotency.account, account), eq(idempotency.topicId, topicId), eq(idempotency.key, key)),
      )
      .limit(1);
    const row = rows[0];
    if (row?.status === "done") return row.response as SubmitResponse;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new HttpError(409, ErrorCode.CONFLICT, "idempotent submit is still in flight");
}

/** C9: re-check announcement posting rights (ACL role + community role) on the given executor. */
async function assertAnnouncementPoster(
  db: DbExecutor,
  conversation: { id: string; serverId: string | null },
  account: string,
): Promise<void> {
  const denied = () =>
    new HttpError(
      403,
      ErrorCode.FORBIDDEN,
      "only community owners or admins can post announcements",
    );
  const allowed = await db
    .select({ role: acl.role })
    .from(acl)
    .where(and(eq(acl.conversationId, conversation.id), eq(acl.account, account)))
    .limit(1);
  if (!allowed[0] || (allowed[0].role !== "owner" && allowed[0].role !== "admin")) throw denied();
  if (conversation.serverId) {
    const srvMember = await db
      .select({ role: serverMembers.role, status: serverMembers.status })
      .from(serverMembers)
      .where(
        and(
          eq(serverMembers.serverId, conversation.serverId),
          eq(serverMembers.account, account),
        ),
      )
      .limit(1);
    const srvAdmin =
      srvMember[0]?.status === "member" &&
      (srvMember[0].role === "owner" || srvMember[0].role === "admin");
    if (!srvAdmin) throw denied();
  }
}

export async function submitTopicMessage(
  db: Database,
  runtime: ApiRuntime,
  config: ApiConfig,
  caller: { account: string; deviceId: string },
  topicId: string,
  envelopeB64: string,
  idempotencyKey: string | undefined,
) {
  if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "invalid Idempotency-Key header");
  }
  rateLimiter.hit(`relay:${caller.account}`, config.relayMsgsPerMin, 60_000);
  rateLimiter.hit(`relay-device:${caller.deviceId}`, config.relayMsgsPerMin, 60_000);
  const bytes = decodeEnvelopeBytes(envelopeB64);
  const decoded = decodeEnvelope(bytes);
  if (!decoded) throw new HttpError(400, ErrorCode.INVALID_REQUEST, "envelope header is invalid");
  if (decoded.kind === EnvelopeKind.KEY_BINDING || decoded.kind === EnvelopeKind.KEY_REVOKE) {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "directory envelopes use /v1/directory/submit");
  }
  const info = await topicKind(db, runtime, topicId);
  if (info.kind === "directory") {
    throw new HttpError(400, ErrorCode.INVALID_REQUEST, "use directory endpoints for the directory topic");
  }
  if (info.kind === "inbox") {
    if (decoded.kind !== EnvelopeKind.MLS_WELCOME) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "inbox topics accept MLS_WELCOME only");
    }
  } else if (info.kind === "conversation") {
    const allowed = await db
      .select()
      .from(acl)
      .where(and(eq(acl.conversationId, info.conversation.id), eq(acl.account, caller.account)))
      .limit(1);
    if (!allowed[0]) throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not on the conversation ACL");
    if (info.conversation.isAnnouncement) {
      const aclAdmin = allowed[0].role === "owner" || allowed[0].role === "admin";
      if (!aclAdmin) {
        throw new HttpError(
          403,
          ErrorCode.FORBIDDEN,
          "only community owners or admins can post announcements",
        );
      }
      if (info.conversation.serverId) {
        const srvMember = await db
          .select({ role: serverMembers.role, status: serverMembers.status })
          .from(serverMembers)
          .where(
            and(
              eq(serverMembers.serverId, info.conversation.serverId),
              eq(serverMembers.account, caller.account),
            ),
          )
          .limit(1);
        const srvAdmin =
          srvMember[0]?.status === "member" &&
          (srvMember[0].role === "owner" || srvMember[0].role === "admin");
        if (!srvAdmin) {
          throw new HttpError(
            403,
            ErrorCode.FORBIDDEN,
            "only community owners or admins can post announcements",
          );
        }
      }
    }
    if (decoded.kind !== EnvelopeKind.MLS_APP && decoded.kind !== EnvelopeKind.MLS_COMMIT) {
      throw new HttpError(400, ErrorCode.INVALID_REQUEST, "conversation topics accept MLS_APP or MLS_COMMIT");
    }
  } else {
    throw new HttpError(404, ErrorCode.NOT_FOUND, "unknown topic");
  }

  if (idempotencyKey) {
    const claimed = await db
      .insert(idempotency)
      .values({
        key: idempotencyKey,
        account: caller.account,
        topicId,
        status: "pending",
        response: {},
      })
      .onConflictDoNothing()
      .returning();
    if (claimed.length === 0) {
      return waitForIdempotentResponse(db, caller.account, topicId, idempotencyKey);
    }
  }

  const submitAndPersist = async (db: DbExecutor, relay: HcsRelay = runtime.relay) => {
    const submitted = await relay.submit(topicId, bytes, { maxChunks: 6 });
    await persistSubmit(db, relay, topicId, submitted.firstSeq, submitted.lastSeq);
    const response: SubmitResponse = {
      firstSeq: submitted.firstSeq,
      lastSeq: submitted.lastSeq,
      consensusTimestamp: submitted.consensusTimestamp,
      topicId,
    };
    if (idempotencyKey) {
      await db
        .update(idempotency)
        .set({ status: "done", response })
        .where(
          and(
            eq(idempotency.account, caller.account),
            eq(idempotency.topicId, topicId),
            eq(idempotency.key, idempotencyKey),
          ),
        );
    }
    runtime.hub.publishMsg({
      type: "msg",
      topicId,
      firstSeq: submitted.firstSeq,
      lastSeq: submitted.lastSeq,
      consensusTimestamp: submitted.consensusTimestamp,
      payload: envelopeB64,
    });
    return response;
  };

  try {
    if (info.kind === "conversation" && info.conversation.isAnnouncement && info.conversation.serverId) {
      // C9: hold a share lock on the community row across the submit so a concurrent
      // demotion/removal (which takes FOR UPDATE on the same row) cannot slip a post through.
      const conversation = info.conversation;
      const serverId = info.conversation.serverId;
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM servers WHERE id = ${serverId} FOR SHARE`);
        await assertAnnouncementPoster(tx, conversation, caller.account);
        return submitAndPersist(tx, runtime.relay.withDb?.(tx) ?? runtime.relay);
      });
    }
    return await submitAndPersist(db);
  } catch (error) {
    if (idempotencyKey) {
      await db
        .delete(idempotency)
        .where(
          and(
            eq(idempotency.account, caller.account),
            eq(idempotency.topicId, topicId),
            eq(idempotency.key, idempotencyKey),
            eq(idempotency.status, "pending"),
          ),
        );
    }
    throw error;
  }
}



export async function getTopicMessages(
  db: Database,
  runtime: ApiRuntime,
  topicId: string,
  account: string,
  after: number,
  limit: number,
) {
  await authorizeTopicAccess(db, runtime, topicId, account);
  await backfillTopic(db, runtime.relay, topicId);
  const chunks = await loadCachedChunks(db, topicId, after);
  const messages = reassembleAfter(chunks, after, limit);
  return { messages: encodeMessages(messages) };
}

export async function updateAcl(
  db: Database,
  runtime: ApiRuntime,
  conversationId: string,
  caller: string,
  add: string[],
  remove: string[],
) {
  const denied = () =>
    new HttpError(403, ErrorCode.FORBIDDEN, "only owners or admins may update the ACL");
  const isAdmin = (role: string | undefined) => role === "owner" || role === "admin";
  const initial = await db
    .select({ role: acl.role })
    .from(acl)
    .where(and(eq(acl.conversationId, conversationId), eq(acl.account, caller)))
    .limit(1);
  if (!isAdmin(initial[0]?.role)) throw denied();

  const topicId = await db.transaction(async (tx) => {
    // Same lock as pending add/remove/complete: membership changes serialize per conversation.
    await tx.execute(sql`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`);
    const membership = await tx
      .select()
      .from(acl)
      .where(and(eq(acl.conversationId, conversationId), eq(acl.account, caller)))
      .limit(1);
    if (!membership[0] || !isAdmin(membership[0].role)) throw denied();
    const conversation = await tx
      .select({ id: conversations.id, topicId: conversations.topicId })
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);
    for (const account of [...add, ...remove]) {
      if (!isAccountId(account)) {
        throw new HttpError(400, ErrorCode.INVALID_ACCOUNT, "account must be 0.0.<num>");
      }
    }
    if (remove.length > 0 && membership[0].role !== "owner") {
      const targets = await tx
        .select({ account: acl.account, role: acl.role })
        .from(acl)
        .where(and(eq(acl.conversationId, conversationId), inArray(acl.account, remove)));
      if (targets.some((target) => target.role === "owner")) {
        throw new HttpError(403, ErrorCode.FORBIDDEN, "only an owner may remove an owner");
      }
    }
    for (const account of add) {
      await tx.insert(acl).values({ conversationId, account, role: "member" }).onConflictDoNothing();
    }
    for (const account of remove) {
      await tx.delete(acl).where(and(eq(acl.conversationId, conversationId), eq(acl.account, account)));
    }
    // An explicit ACL change supersedes any pending invite for the same account, so a
    // stale pending row can never bring back a removed member through complete.
    const changed = [...new Set([...add, ...remove])];
    if (changed.length > 0) {
      await tx
        .delete(conversationPendingMembers)
        .where(
          and(
            eq(conversationPendingMembers.conversationId, conversationId),
            inArray(conversationPendingMembers.account, changed),
          ),
        );
    }
    return conversation[0]?.topicId ?? null;
  });
  if (topicId) {
    for (const account of remove) runtime.hub.unsubscribeAccount(account, topicId);
  }
}
