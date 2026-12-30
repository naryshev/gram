import type { FriendRequest, FriendRequestsListResponse } from "@gram/api-client";
import { parseAccountId } from "./account.js";

export interface FriendBookmark {
  accountId: string;
  nickname: string;
  note: string;
  addedAt: string;
}

export const EMPTY_FRIEND_REQUESTS: FriendRequestsListResponse = {
  incoming: [],
  outgoing: [],
  friends: [],
};

export type FriendRelationship =
  | { kind: "self" }
  | { kind: "friends"; request?: FriendRequest }
  | { kind: "outgoing"; request: FriendRequest }
  | { kind: "incoming"; request: FriendRequest }
  | { kind: "none" };

const FRIENDS_KEY = "gram-friends";

export function friendsStorageKey(accountId: string): string {
  return `${FRIENDS_KEY}:${accountId}`;
}

function readFriends(accountId: string): FriendBookmark[] {
  try {
    const raw = localStorage.getItem(friendsStorageKey(accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const item = row as Record<string, unknown>;
      if (typeof item.accountId !== "string") return [];
      const account = parseAccountId(item.accountId);
      if (!account.ok) return [];
      return [
        {
          accountId: account.accountId,
          nickname: typeof item.nickname === "string" ? item.nickname : "",
          note: typeof item.note === "string" ? item.note : "",
          addedAt: typeof item.addedAt === "string" ? item.addedAt : new Date().toISOString(),
        },
      ];
    });
  } catch {
    return [];
  }
}

function writeFriends(accountId: string, friends: FriendBookmark[]): void {
  localStorage.setItem(friendsStorageKey(accountId), JSON.stringify(friends));
}

export function listFriends(ownerAccountId: string): FriendBookmark[] {
  const owner = parseAccountId(ownerAccountId);
  if (!owner.ok) return [];
  return readFriends(owner.accountId);
}

export function bookmarkFriend(
  ownerAccountId: string,
  peerAccountId: string,
  extras: { nickname?: string; note?: string } = {},
): FriendBookmark {
  const owner = parseAccountId(ownerAccountId);
  const peer = parseAccountId(peerAccountId);
  if (!owner.ok) throw new Error(owner.message);
  if (!peer.ok) throw new Error(peer.message);
  if (owner.accountId === peer.accountId) {
    throw new Error("You cannot bookmark your own wallet as a Friend.");
  }
  const friends = readFriends(owner.accountId).filter((item) => item.accountId !== peer.accountId);
  const next: FriendBookmark = {
    accountId: peer.accountId,
    nickname: extras.nickname?.trim() ?? "",
    note: extras.note?.trim() ?? "",
    addedAt: new Date().toISOString(),
  };
  friends.push(next);
  writeFriends(owner.accountId, friends);
  return next;
}

export function updateFriend(
  ownerAccountId: string,
  peerAccountId: string,
  extras: { nickname?: string; note?: string },
): FriendBookmark {
  const owner = parseAccountId(ownerAccountId);
  const peer = parseAccountId(peerAccountId);
  if (!owner.ok) throw new Error(owner.message);
  if (!peer.ok) throw new Error(peer.message);
  const friends = readFriends(owner.accountId);
  const current = friends.find((item) => item.accountId === peer.accountId);
  if (!current) throw new Error("That Friend bookmark was not found.");
  const next: FriendBookmark = {
    ...current,
    nickname: extras.nickname !== undefined ? extras.nickname.trim() : current.nickname,
    note: extras.note !== undefined ? extras.note.trim() : current.note,
  };
  writeFriends(
    owner.accountId,
    friends.map((item) => (item.accountId === peer.accountId ? next : item)),
  );
  return next;
}

export function unbookmarkFriend(ownerAccountId: string, peerAccountId: string): void {
  const owner = parseAccountId(ownerAccountId);
  const peer = parseAccountId(peerAccountId);
  if (!owner.ok) throw new Error(owner.message);
  if (!peer.ok) throw new Error(peer.message);
  writeFriends(
    owner.accountId,
    readFriends(owner.accountId).filter((item) => item.accountId !== peer.accountId),
  );
}

export function isFriend(ownerAccountId: string, peerAccountId: string): boolean {
  return listFriends(ownerAccountId).some((item) => item.accountId === peerAccountId);
}

export function friendAccountFromRequest(selfAccountId: string, request: FriendRequest): string {
  return request.fromAccount === selfAccountId ? request.toAccount : request.fromAccount;
}

export function relationshipForAccount(
  selfAccountId: string,
  targetAccountId: string,
  state: FriendRequestsListResponse,
): FriendRelationship {
  if (selfAccountId === targetAccountId) return { kind: "self" };
  const serverFriend = state.friends.find(
    (item) => friendAccountFromRequest(selfAccountId, item) === targetAccountId,
  );
  if (serverFriend) return { kind: "friends", request: serverFriend };
  // Server pending requests take priority over stale locally saved friend bookmarks,
  // so Accept/Decline (or Cancel request) stay reachable for a bookmarked peer.
  const incoming = state.incoming.find(
    (item) => item.status === "pending" && item.fromAccount === targetAccountId,
  );
  if (incoming) return { kind: "incoming", request: incoming };
  const outgoing = state.outgoing.find(
    (item) => item.status === "pending" && item.toAccount === targetAccountId,
  );
  if (outgoing) return { kind: "outgoing", request: outgoing };
  if (isFriend(selfAccountId, targetAccountId)) return { kind: "friends" };
  return { kind: "none" };
}

export function isFriendWithState(
  selfAccountId: string,
  targetAccountId: string,
  state: FriendRequestsListResponse,
): boolean {
  return relationshipForAccount(selfAccountId, targetAccountId, state).kind === "friends";
}

export function mergedFriendsList(
  ownerAccountId: string,
  serverFriends: FriendRequest[],
): FriendBookmark[] {
  const local = listFriends(ownerAccountId);
  const byAccount = new Map<string, FriendBookmark>();
  for (const item of local) {
    byAccount.set(item.accountId, item);
  }
  for (const req of serverFriends) {
    const accountId = friendAccountFromRequest(ownerAccountId, req);
    if (accountId === ownerAccountId) continue;
    const existing = byAccount.get(accountId);
    if (!existing) {
      byAccount.set(accountId, {
        accountId,
        nickname: "",
        note: "",
        addedAt: req.updatedAt || req.createdAt,
      });
    }
  }
  return [...byAccount.values()];
}
