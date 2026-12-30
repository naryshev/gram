import type { ChatBubble, ThreadActivity } from "./chat-service.js";
import { formatHandle } from "./handles.js";
import { viewProfile, type WalletProfile } from "./profile.js";
import { groupThreadKey } from "../state/session.js";

export const SEARCH_DEBOUNCE_MS = 220;
export const SEARCH_EMPTY_COPY = "No matching chats, channels, or wallets.";

export interface ChannelHit {
  id: string;
  name: string;
  href: string;
  preview: string;
}

export interface ChatHit {
  id: string;
  label: string;
  href: string;
  preview: string;
  accountId?: string;
}

export interface MessageHit {
  threadId: string;
  href: string;
  title: string;
  snippet: string;
}

function matchesQuery(query: string, ...parts: Array<string | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return parts.some((part) => (part ?? "").toLowerCase().includes(needle));
}

function snippetFor(message: ChatBubble): string {
  if (message.deleted) {
    return message.deletedScope === "me" ? "🚫 You deleted this message" : "This message was deleted";
  }
  if (message.text) return message.text;
  if (message.amount) return `${message.amount} ℏ`;
  if (message.attachment) return message.attachment.name;
  return "";
}

export function searchChannels(
  query: string,
  groups: Array<{ id: string; name: string; kind: string }>,
  servers: Array<{
    id: string;
    name: string;
    channels: Array<{ id: string; name: string; groupId: string }>;
  }>,
): ChannelHit[] {
  const hits: ChannelHit[] = [];
  for (const group of groups) {
    if (group.kind !== "group") continue;
    if (!matchesQuery(query, group.name)) continue;
    hits.push({
      id: group.id,
      name: group.name,
      href: `/groups/${group.id}`,
      preview: "Group chat",
    });
  }
  for (const server of servers) {
    for (const channel of server.channels) {
      if (!matchesQuery(query, server.name, channel.name, `#${channel.name}`)) continue;
      hits.push({
        id: `${server.id}:${channel.id}`,
        name: `${server.name} #${channel.name}`,
        href: `/servers/${server.id}/${channel.id}`,
        preview: "Channel",
      });
    }
  }
  return hits;
}

export function searchChats(
  query: string,
  selfId: string,
  dmIds: string[],
  profiles: Record<string, WalletProfile | null>,
  threads: Record<string, ChatBubble[]>,
  threadActivity: Record<string, ThreadActivity> = {},
): ChatHit[] {
  const hits: ChatHit[] = [];
  const savedPreview = threads[selfId]?.at(-1);
  const savedText = savedPreview ? snippetFor(savedPreview) : selfId;
  if (matchesQuery(query, "Saved Notes", "You", selfId, savedText)) {
    hits.push({
      id: selfId,
      label: "You",
      href: `/chats/${selfId}`,
      preview: savedText || selfId,
      accountId: selfId,
    });
  }
  for (const id of dmIds) {
    const handle = formatHandle(viewProfile(id, profiles[id] ?? null).displayName);
    const last = threads[id]?.at(-1);
    const activity = threadActivity[id];
    const preview = last
      ? snippetFor(last)
      : activity && activity.messageCount > 0
        ? activity.messageCount === 1
          ? "Encrypted message"
          : `${activity.messageCount} encrypted messages`
        : "No messages yet";
    if (!matchesQuery(query, handle, id, preview)) continue;
    hits.push({
      id,
      label: handle,
      href: `/chats/${id}`,
      preview,
      accountId: id,
    });
  }
  return hits;
}

export function searchMessages(
  query: string,
  selfId: string,
  threads: Record<string, ChatBubble[]>,
  groups: Array<{ id: string; name: string }>,
  profiles: Record<string, WalletProfile | null>,
): MessageHit[] {
  const hits: MessageHit[] = [];
  for (const [threadId, messages] of Object.entries(threads)) {
    for (const message of messages) {
      const snippet = snippetFor(message);
      if (!matchesQuery(query, snippet, message.from)) continue;
      const group = threadId.startsWith("group:")
        ? groups.find((item) => groupThreadKey(item.id) === threadId)
        : null;
      const title = group
        ? group.name
        : threadId === selfId
          ? "You"
          : formatHandle(viewProfile(threadId, profiles[threadId] ?? null).displayName);
      hits.push({
        threadId,
        href: group ? `/groups/${group.id}` : `/chats/${threadId}`,
        title,
        snippet,
      });
    }
  }
  return hits;
}
