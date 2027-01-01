import type { FriendRequestsListResponse } from "@gram/api-client";
import type { ChatBubble } from "./chat-service.js";
import type { GroupRecord } from "./groups.js";
import type { ServerRecord } from "./servers.js";

/**
 * Notification bell feed, built only from data the client already holds:
 * incoming message requests, pending community join approvals (admins), and
 * HBAR payments received. Group/community invites and mentions have no
 * client-side inbox, so they are not listed.
 */
export type NotificationKind = "request" | "approval" | "payment";

export interface NotificationItem {
  id: string;
  kind: NotificationKind;
  title: string;
  detail: string;
  to: string;
  /** Sort time in ms (0 when unknown). */
  at: number;
  read: boolean;
}

export interface NotificationSource {
  selfId: string;
  friendRequests: FriendRequestsListResponse;
  communities: ServerRecord[];
  groups: GroupRecord[];
  threads: Record<string, ChatBubble[]>;
  profiles: Record<string, { displayName?: string | null } | null | undefined>;
  readIds: ReadonlySet<string>;
}

const READS_PREFIX = "gram-notification-reads:";
const READS_EVENT = "gram-notification-reads-change";
const MAX_READ_IDS = 500;
const MAX_PAYMENTS = 30;

export function notificationReadsKey(accountId: string): string {
  return READS_PREFIX + accountId;
}

export function readNotificationReads(accountId: string): Set<string> {
  try {
    const raw = localStorage.getItem(notificationReadsKey(accountId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : []);
  } catch {
    return new Set();
  }
}

export function markNotificationsRead(accountId: string, ids: readonly string[]): void {
  const next = [...readNotificationReads(accountId)];
  for (const id of ids) if (!next.includes(id)) next.push(id);
  try {
    localStorage.setItem(notificationReadsKey(accountId), JSON.stringify(next.slice(-MAX_READ_IDS)));
  } catch {
    // Ignore quota / privacy-mode errors.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(READS_EVENT, { detail: accountId }));
  }
}

export function subscribeNotificationReads(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(READS_PREFIX)) listener();
  };
  window.addEventListener(READS_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(READS_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

function timeOf(value: string | undefined): number {
  if (!value) return 0;
  // Hedera consensus timestamps look like "1700000000.123456789".
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function handleFor(accountId: string, profiles: NotificationSource["profiles"], format: (n: string) => string): string {
  const name = profiles[accountId]?.displayName?.trim();
  return name ? format(name) : accountId;
}

function isCommunityAdmin(community: ServerRecord, selfId: string): boolean {
  return (
    community.owner === selfId ||
    community.role === "owner" ||
    community.role === "admin" ||
    community.admins.includes(selfId)
  );
}

function groupRoute(groupId: string, groups: GroupRecord[], communities: ServerRecord[]): string {
  const group = groups.find((g) => g.id === groupId);
  if (group?.serverId) {
    const community = communities.find((c) => c.id === group.serverId);
    const channel = community?.channels.find((c) => c.groupId === groupId || c.id === group.channelId);
    if (channel) return `/servers/${group.serverId}/${channel.id}`;
    return `/servers/${group.serverId}`;
  }
  return `/groups/${groupId}`;
}

export function buildNotifications(
  source: NotificationSource,
  formatHandle: (name: string) => string = (n) => n,
): NotificationItem[] {
  const { selfId, profiles, readIds } = source;
  const items: NotificationItem[] = [];

  for (const req of source.friendRequests.incoming) {
    if (req.status !== "pending") continue;
    const id = "request:" + req.id;
    items.push({
      id,
      kind: "request",
      title: "Message request",
      detail: `${handleFor(req.fromAccount, profiles, formatHandle)}: ${req.introMessage?.trim() || "Sent you a message request"}`,
      to: `/chats/request/${req.id}`,
      at: timeOf(req.createdAt),
      read: readIds.has(id),
    });
  }

  for (const community of source.communities) {
    if (!isCommunityAdmin(community, selfId)) continue;
    for (const account of community.pending) {
      const id = `approval:${community.id}:${account}`;
      items.push({
        id,
        kind: "approval",
        title: "Join request",
        detail: `${handleFor(account, profiles, formatHandle)} wants to join ${community.name}`,
        to: `/servers/${community.id}`,
        at: 0,
        read: readIds.has(id),
      });
    }
  }

  const payments: NotificationItem[] = [];
  for (const [threadKey, bubbles] of Object.entries(source.threads)) {
    bubbles.forEach((bubble, index) => {
      if (!bubble.amount || bubble.from === selfId || bubble.deleted) return;
      const id = `payment:${threadKey}:${bubble.id ?? bubble.consensusTimestamp ?? index}`;
      const isGroup = threadKey.startsWith("group:");
      const groupId = isGroup ? threadKey.slice("group:".length) : "";
      const group = isGroup ? source.groups.find((g) => g.id === groupId) : undefined;
      const where = isGroup ? ` in ${group?.name ?? "a group"}` : "";
      const title =
        bubble.paymentStatus === "confirmed"
          ? "Payment received"
          : bubble.paymentStatus === "failed" || bubble.paymentStatus === "rejected"
            ? "Payment failed"
            : bubble.paymentStatus === "unverified"
              ? "Payment unverified"
              : "Payment pending";
      payments.push({
        id,
        kind: "payment",
        title,
        detail: `${bubble.amount} HBAR from ${handleFor(bubble.from, profiles, formatHandle)}${where}`,
        to: isGroup ? groupRoute(groupId, source.groups, source.communities) : `/chats/${threadKey}`,
        at: timeOf(bubble.sentAt ?? bubble.consensusTimestamp),
        read: readIds.has(id),
      });
    });
  }
  payments.sort((a, b) => b.at - a.at);
  items.push(...payments.slice(0, MAX_PAYMENTS));

  return items.sort((a, b) => b.at - a.at);
}

export function unreadNotificationCount(items: readonly NotificationItem[]): number {
  return items.filter((item) => !item.read).length;
}
