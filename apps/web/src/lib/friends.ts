import { parseAccountId } from "./account.js";

export interface FriendBookmark {
  accountId: string;
  nickname: string;
  note: string;
  addedAt: string;
}

const FRIENDS_KEY = "gram-friends";

function storageKey(accountId: string): string {
  return `${FRIENDS_KEY}:${accountId}`;
}

function readFriends(accountId: string): FriendBookmark[] {
  try {
    const raw = localStorage.getItem(storageKey(accountId));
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
  localStorage.setItem(storageKey(accountId), JSON.stringify(friends));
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
