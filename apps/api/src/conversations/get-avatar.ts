import { and, eq, isNull } from "drizzle-orm";
import { ErrorCode, type ConversationAvatarResponse } from "@gram/api-client";
import type { Database } from "../db/client.js";
import { acl, conversations } from "../db/schema.js";
import { HttpError } from "../errors.js";
import { conversationAvatarHash } from "./avatar.js";

/** Avatar of a visible conversation, for any current member (including plain members). */
export async function getConversationAvatar(
  db: Database,
  conversationId: string,
  caller: string,
): Promise<ConversationAvatarResponse> {
  const rows = await db
    .select({ id: conversations.id, avatar: conversations.avatar })
    .from(acl)
    .innerJoin(conversations, eq(conversations.id, acl.conversationId))
    .where(
      and(
        eq(acl.conversationId, conversationId),
        eq(acl.account, caller),
        isNull(conversations.hiddenAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new HttpError(403, ErrorCode.FORBIDDEN, "account is not on the conversation ACL");
  }
  const avatar = row.avatar ?? null;
  return { conversationId: row.id, avatar, avatarHash: conversationAvatarHash(avatar) };
}

/** RFC 9110 If-None-Match uses weak comparison and may carry a list or "*". */
export function ifNoneMatchSatisfied(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(",") : header;
  return value.split(",").some((part) => {
    const tag = part.trim();
    if (tag === "*") return true;
    return (tag.startsWith("W/") ? tag.slice(2) : tag) === etag;
  });
}
