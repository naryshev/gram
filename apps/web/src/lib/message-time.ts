import type { ChatBubble } from "./chat-service.js";

const GROUP_GAP_MS = 15 * 60 * 1000;

function parse(value: string | undefined): Date | null {
  if (!value) return null;
  const date = /^\d+(\.\d+)?$/.test(value)
    ? new Date(Number(value.split(".")[0]) * 1000)
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function messageDate(message: ChatBubble): Date | null {
  return parse(message.sentAt) ?? parse(message.consensusTimestamp);
}

function dayNumber(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

export function formatFullMessageTime(date: Date): string {
  return date.toLocaleString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatGroupTime(date: Date, now: Date = new Date()): string {
  const days = dayNumber(now) - dayNumber(date);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  if (days > 1 && days < 7) {
    return `${date.toLocaleDateString([], { weekday: "long" })} ${time}`;
  }
  return formatFullMessageTime(date);
}

export function startsTimeGroup(previous: Date | null, current: Date): boolean {
  if (!previous) return true;
  return (
    current.getTime() - previous.getTime() > GROUP_GAP_MS ||
    dayNumber(previous) !== dayNumber(current)
  );
}

/** System notices are left unchanged and do not affect grouping. */
export function groupTimestampAt(messages: readonly ChatBubble[], index: number): Date | null {
  const message = messages[index];
  if (!message || message.systemEvent) return null;
  const current = messageDate(message);
  if (!current) return null;
  let previous: Date | null = null;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (!candidate || candidate.systemEvent) continue;
    previous = messageDate(candidate);
    if (previous) break;
  }
  return startsTimeGroup(previous, current) ? current : null;
}
