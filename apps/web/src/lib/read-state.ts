import type { ChatBubble } from "./chat-service.js";
import type { ThreadPrefsRecord } from "./thread-prefs.js";

type Message = Pick<
  ChatBubble,
  "from" | "systemEvent" | "sequence" | "id" | "consensusTimestamp" | "sentAt" | "text"
>;

export function isSeq(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function newestSequence(messages: readonly Pick<ChatBubble, "sequence">[]): number {
  let newest = 0;
  for (const message of messages) {
    if (isSeq(message.sequence)) newest = Math.max(newest, message.sequence);
  }
  return newest;
}

function legacyId(message: Message): string {
  return JSON.stringify([
    message.id ?? "",
    message.consensusTimestamp ?? "",
    message.from,
    message.consensusTimestamp || message.id
      ? ""
      : [message.sentAt ?? "", hashText(message.text ?? "")],
  ]);
}

function hashText(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(36);
}

/** Older cached attachments and local messages may not have a sequence. */
export function unsequencedReadIds(messages: readonly Message[], selfId: string): string[] {
  return messages
    .filter((m) => m.from !== selfId && !m.systemEvent && !isSeq(m.sequence))
    .map(legacyId)
    .slice(-500);
}

export function unreadMessages(
  messages: readonly Message[],
  selfId: string,
  pref: ThreadPrefsRecord | undefined,
): number {
  const peers = messages.filter((m) => m.from !== selfId && !m.systemEvent);
  if (typeof pref?.readUpTo !== "number") {
    if (typeof pref?.legacyReadCount === "number") {
      return Math.max(0, peers.length - pref.legacyReadCount);
    }
    return peers.length;
  }
  const read = pref.readUpTo;
  const legacy = new Set(pref.readUnsequenced ?? []);
  let unread = 0;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.from === selfId || m.systemEvent) continue;
    if (isSeq(m.sequence)) {
      if (m.sequence > read) unread++;
      continue;
    }
    if (legacy.has(legacyId(m))) continue;
    // Legacy attachments and payments saved before sequences were attached:
    // a later message that has already been read places this one before the read point.
    let following: number | undefined;
    for (let j = i + 1; j < messages.length; j++) {
      const next = messages[j]!.sequence;
      if (isSeq(next)) {
        following = next;
        break;
      }
    }
    if (following !== undefined && following <= read) continue;
    unread++;
  }
  return unread;
}
