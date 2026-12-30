import type { AccountId } from "@gram/protocol";
import { MAX_EDIT_REV, type DeleteAppMessage, type EditAppMessage } from "./app-message.js";
import type { ChatBubble, MessageEditRevision } from "./chat-service.js";
import { parseAccountId } from "./account.js";
import { purgeDeletedBubble, sentAtFromBubble } from "./message-ux.js";

const PENDING_CONTROLS_PREFIX = "gram-pending-controls:";
const MAX_PENDING_PER_THREAD = 200;
/** Total buffered controls per account, across all threads. */
export const MAX_PENDING_PER_ACCOUNT = 500;
/** Total serialized size of one account's pending-control buffer. */
export const MAX_PENDING_BYTES_PER_ACCOUNT = 256 * 1024;
/** Buffered controls whose target never arrives are dropped after this long. */
export const PENDING_CONTROL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TARGET_ID_LENGTH = 200;
const MAX_EDIT_BODY_LENGTH = 16 * 1024;

type PendingControlBody =
  | {
      kind: "edit";
      sender: AccountId;
      targetId: string;
      rev: number;
      body: string;
      at: string;
      consensusTimestamp?: string;
    }
  | {
      kind: "delete";
      sender: AccountId;
      targetId: string;
      at: string;
      consensusTimestamp?: string;
    };

/** A buffered control plus the local time it was buffered (for the TTL). */
export type PendingControl = PendingControlBody & { receivedAt?: number };

type PendingControlStore = Record<string, PendingControl[]>;

export function pendingControlsStorageKey(accountId: string): string {
  return `${PENDING_CONTROLS_PREFIX}${accountId}`;
}

function isNativeAccount(value: unknown): value is string {
  return typeof value === "string" && parseAccountId(value).ok;
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** Validate one stored entry; returns null for malformed entries. */
function sanitizePendingControl(raw: unknown, now: number): PendingControl | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (!isNativeAccount(item.sender)) return null;
  if (!isBoundedString(item.targetId, MAX_TARGET_ID_LENGTH)) return null;
  if (typeof item.at !== "string" || item.at.length > 64) return null;
  if (
    item.consensusTimestamp !== undefined &&
    (typeof item.consensusTimestamp !== "string" || item.consensusTimestamp.length > 64)
  ) {
    return null;
  }
  let receivedAt = now;
  if (item.receivedAt !== undefined) {
    if (typeof item.receivedAt !== "number" || !Number.isFinite(item.receivedAt)) return null;
    receivedAt = item.receivedAt;
  }
  const consensus =
    typeof item.consensusTimestamp === "string" ? { consensusTimestamp: item.consensusTimestamp } : {};
  if (item.kind === "edit") {
    if (
      typeof item.rev !== "number" ||
      !Number.isInteger(item.rev) ||
      item.rev < 1 ||
      item.rev > MAX_EDIT_REV
    ) {
      return null;
    }
    if (typeof item.body !== "string" || item.body.length > MAX_EDIT_BODY_LENGTH) return null;
    return {
      kind: "edit",
      sender: item.sender,
      targetId: item.targetId,
      rev: item.rev,
      body: item.body,
      at: item.at,
      receivedAt,
      ...consensus,
    };
  }
  if (item.kind === "delete") {
    return {
      kind: "delete",
      sender: item.sender,
      targetId: item.targetId,
      at: item.at,
      receivedAt,
      ...consensus,
    };
  }
  return null;
}

function entryBytes(threadKey: string, item: PendingControl): number {
  return JSON.stringify(item).length + threadKey.length + 4;
}

function totalEntries(store: PendingControlStore): number {
  return Object.values(store).reduce((sum, list) => sum + list.length, 0);
}

function totalBytes(store: PendingControlStore): number {
  return Object.entries(store).reduce(
    (sum, [threadKey, list]) => sum + list.reduce((s, item) => s + entryBytes(threadKey, item), 2),
    2,
  );
}

/** Drop expired entries and enforce the per-account entry and byte caps (oldest first). */
function enforcePendingLimits(store: PendingControlStore, now: number): PendingControlStore {
  const next: PendingControlStore = {};
  for (const [threadKey, list] of Object.entries(store)) {
    const kept = list.filter((item) => now - (item.receivedAt ?? now) <= PENDING_CONTROL_TTL_MS);
    if (kept.length > 0) next[threadKey] = kept;
  }
  const flat: Array<{ threadKey: string; item: PendingControl }> = [];
  for (const [threadKey, list] of Object.entries(next)) {
    for (const item of list) flat.push({ threadKey, item });
  }
  flat.sort((a, b) => (a.item.receivedAt ?? 0) - (b.item.receivedAt ?? 0));
  let count = flat.length;
  let bytes = totalBytes(next);
  const drop = new Set<PendingControl>();
  for (const entry of flat) {
    if (count <= MAX_PENDING_PER_ACCOUNT && bytes <= MAX_PENDING_BYTES_PER_ACCOUNT) break;
    drop.add(entry.item);
    count -= 1;
    bytes -= entryBytes(entry.threadKey, entry.item);
  }
  if (drop.size === 0) return next;
  const trimmed: PendingControlStore = {};
  for (const [threadKey, list] of Object.entries(next)) {
    const kept = list.filter((item) => !drop.has(item));
    if (kept.length > 0) trimmed[threadKey] = kept;
  }
  return trimmed;
}

/**
 * Read one account's buffer, dropping malformed entries, expired entries, and anything
 * beyond the per-account caps. Rewrites storage when anything was dropped.
 */
export function readPendingControls(accountId: string, now = Date.now()): PendingControlStore {
  try {
    const raw = localStorage.getItem(pendingControlsStorageKey(accountId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      localStorage.removeItem(pendingControlsStorageKey(accountId));
      return {};
    }
    const clean: PendingControlStore = {};
    for (const [threadKey, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list) || threadKey.length > MAX_TARGET_ID_LENGTH) continue;
      const items = list
        .map((item) => sanitizePendingControl(item, now))
        .filter((item): item is PendingControl => item !== null);
      if (items.length > 0) clean[threadKey] = items;
    }
    const limited = enforcePendingLimits(clean, now);
    if (JSON.stringify(limited) !== raw) writePendingControls(accountId, limited);
    return limited;
  } catch {
    return {};
  }
}

export function writePendingControls(accountId: string, store: PendingControlStore): void {
  if (Object.keys(store).length === 0) {
    localStorage.removeItem(pendingControlsStorageKey(accountId));
    return;
  }
  localStorage.setItem(pendingControlsStorageKey(accountId), JSON.stringify(store));
}

export function clearPendingControls(accountId: string): void {
  localStorage.removeItem(pendingControlsStorageKey(accountId));
}

/**
 * Payload ids that use the reserved `ts:` prefix are ignored, so a sender cannot
 * make its message's id look like another message's `ts:<consensusTimestamp>` key.
 */
export function isReservedPayloadId(id: string | undefined | null): boolean {
  return typeof id === "string" && id.startsWith("ts:");
}

/**
 * Pick the id to store for a received message. Drops reserved `ts:` ids and ids that
 * collide with a different message already in the thread (same id, different sender or
 * different consensus timestamp).
 */
export function acceptPayloadMessageId(
  existing: readonly ChatBubble[],
  id: string | undefined | null,
  sender: string,
  consensusTimestamp: string | undefined,
): string | undefined {
  if (!id || isReservedPayloadId(id)) return undefined;
  const collision = existing.some(
    (bubble) =>
      bubble.id === id &&
      (bubble.from !== sender ||
        (bubble.consensusTimestamp !== undefined &&
          consensusTimestamp !== undefined &&
          bubble.consensusTimestamp !== consensusTimestamp)),
  );
  return collision ? undefined : id;
}

/**
 * Match a control target. Controls only ever match messages from the control's
 * MLS-authenticated sender, so an id collision with another sender's message can
 * never redirect the control.
 */
export function matchesTargetId(bubble: ChatBubble, targetId: string, sender: AccountId): boolean {
  if (!targetId) return false;
  if (bubble.from !== sender) return false;
  if (bubble.id && !isReservedPayloadId(bubble.id) && bubble.id === targetId) return true;
  if (bubble.consensusTimestamp) {
    if (bubble.consensusTimestamp === targetId) return true;
    if (`ts:${bubble.consensusTimestamp}` === targetId) return true;
  }
  return false;
}

/** True when the target id names this bubble, ignoring who sent it. */
function namesBubble(bubble: ChatBubble, targetId: string): boolean {
  if (!targetId) return false;
  if (bubble.id && bubble.id === targetId) return true;
  if (bubble.consensusTimestamp) {
    if (bubble.consensusTimestamp === targetId) return true;
    if (`ts:${bubble.consensusTimestamp}` === targetId) return true;
  }
  return false;
}

/**
 * Locate the control's target among the sender's own messages. If only another
 * sender's message carries that id, the control is unauthorized ("rejected") and
 * must not be buffered as if the target had not arrived yet.
 */
function locateTarget(
  bubbles: ChatBubble[],
  targetId: string,
  sender: AccountId,
): { index: number; status: "found" | "rejected" | "not-found" } {
  const index = bubbles.findIndex((item) => matchesTargetId(item, targetId, sender));
  if (index >= 0) return { index, status: "found" };
  if (bubbles.some((item) => namesBubble(item, targetId))) return { index: -1, status: "rejected" };
  return { index: -1, status: "not-found" };
}

function buildNextEditHistory(
  target: ChatBubble,
  rev: number,
  body: string,
  editedAt: string,
  consensusTimestamp?: string,
): MessageEditRevision[] {
  const existing = [...(target.editHistory ?? [])];
  if (!existing.some((entry) => entry.rev === 0)) {
    existing.unshift({
      rev: 0,
      text: target.text ?? "",
      editedAt: sentAtFromBubble(target),
      ...(target.consensusTimestamp ? { consensusTimestamp: target.consensusTimestamp } : {}),
    });
  }
  const withoutDup = existing.filter((entry) => entry.rev !== rev);
  withoutDup.push({
    rev,
    text: body,
    editedAt,
    ...(consensusTimestamp ? { consensusTimestamp } : {}),
  });
  withoutDup.sort((a, b) => a.rev - b.rev);
  return withoutDup;
}

function isValidRev(rev: number): boolean {
  return Number.isInteger(rev) && rev >= 1 && rev <= MAX_EDIT_REV;
}

/**
 * Apply an MLS-authenticated edit control message to a thread's bubbles.
 *
 * Security invariants:
 * - `authenticatedSender` MUST come from the MLS leaf credential (`decoded.sender`),
 *   never from any field in the plaintext payload.
 * - The target is matched on (sender, id), so ids cannot collide across senders.
 * - Rejected if `authenticatedSender !== target.from`.
 * - Rejected if `target.deleted` is true.
 * - Rejected if `edit.rev <= (target.editRev ?? 0)` or `edit.rev > MAX_EDIT_REV`.
 */
export function applyEditToBubbles(
  bubbles: ChatBubble[],
  edit: Pick<EditAppMessage, "targetId" | "rev" | "body" | "editedAt">,
  authenticatedSender: AccountId,
  controlConsensusTimestamp?: string,
): { bubbles: ChatBubble[]; status: "applied" | "rejected" | "not-found"; updated?: ChatBubble } {
  if (!isValidRev(edit.rev)) return { bubbles, status: "rejected" };
  const located = locateTarget(bubbles, edit.targetId, authenticatedSender);
  if (located.status !== "found") return { bubbles, status: located.status };
  const index = located.index;
  const target = bubbles[index]!;
  if (target.from !== authenticatedSender) return { bubbles, status: "rejected" };
  if (target.deleted || target.systemEvent) return { bubbles, status: "rejected" };
  if (edit.rev <= (target.editRev ?? 0)) {
    return { bubbles, status: "rejected" };
  }
  const editHistory = buildNextEditHistory(
    target,
    edit.rev,
    edit.body,
    edit.editedAt,
    controlConsensusTimestamp,
  );
  const updated: ChatBubble = {
    ...target,
    text: edit.body,
    editedAt: edit.editedAt,
    editRev: edit.rev,
    editHistory,
  };
  const next = [...bubbles];
  next[index] = updated;
  return { bubbles: next, status: "applied", updated };
}

/**
 * Apply an MLS-authenticated delete tombstone ("Delete for everyone").
 *
 * Security invariants:
 * - `authenticatedSender` MUST come from the MLS leaf credential (`decoded.sender`).
 * - The target is matched on (sender, id).
 * - Rejected if `authenticatedSender !== target.from`.
 * - Keeps the bubble at the exact same array index, with original `id`, `sentAt`,
 *   and `consensusTimestamp`, while purging original content and all edit revisions.
 */
export function applyDeleteToBubbles(
  bubbles: ChatBubble[],
  del: Pick<DeleteAppMessage, "targetId" | "deletedAt">,
  authenticatedSender: AccountId,
): { bubbles: ChatBubble[]; status: "applied" | "rejected" | "not-found"; updated?: ChatBubble } {
  const located = locateTarget(bubbles, del.targetId, authenticatedSender);
  if (located.status !== "found") return { bubbles, status: located.status };
  const index = located.index;
  const target = bubbles[index]!;
  if (target.from !== authenticatedSender) return { bubbles, status: "rejected" };
  if (target.systemEvent) return { bubbles, status: "rejected" };
  const updated = purgeDeletedBubble(target, {
    deletedAt: del.deletedAt,
    deletedBy: authenticatedSender,
    deletedScope: "everyone",
  });
  const next = [...bubbles];
  next[index] = updated;
  return { bubbles: next, status: "applied", updated };
}

/**
 * Buffer an out-of-order control message that arrived before its target message.
 * The buffer is bounded per thread, per account (entries and bytes) and by TTL.
 */
export function bufferPendingControl(
  accountId: string,
  threadKey: string,
  control: PendingControlBody,
  now = Date.now(),
): void {
  const store = readPendingControls(accountId, now);
  const list = [...(store[threadKey] ?? [])];
  const duplicate = list.some(
    (item) =>
      item.kind === control.kind &&
      item.targetId === control.targetId &&
      item.sender === control.sender &&
      (item.kind === "delete" || (control.kind === "edit" && item.rev === control.rev)),
  );
  if (duplicate) return;
  list.push({ ...control, receivedAt: now });
  store[threadKey] = list.slice(-MAX_PENDING_PER_THREAD);
  writePendingControls(accountId, enforcePendingLimits(store, now));
}

/**
 * Apply any buffered out-of-order controls whose target message now exists in `bubbles`.
 * Valid edits are applied in ascending revision order, followed by any valid delete tombstone.
 */
export function drainPendingControls(
  accountId: string,
  threadKey: string,
  bubbles: ChatBubble[],
): { bubbles: ChatBubble[]; mutated: ChatBubble[] } {
  const store = readPendingControls(accountId);
  const pending = store[threadKey];
  if (!pending || pending.length === 0 || bubbles.length === 0) {
    return { bubbles, mutated: [] };
  }
  const remaining: PendingControl[] = [];
  const matchedEdits: Array<Extract<PendingControl, { kind: "edit" }>> = [];
  const matchedDeletes: Array<Extract<PendingControl, { kind: "delete" }>> = [];

  for (const item of pending) {
    const located = locateTarget(bubbles, item.targetId, item.sender);
    if (located.status === "not-found") {
      remaining.push(item);
    } else if (item.kind === "edit") {
      matchedEdits.push(item);
    } else {
      matchedDeletes.push(item);
    }
  }

  if (matchedEdits.length === 0 && matchedDeletes.length === 0) {
    if (remaining.length !== pending.length) {
      if (remaining.length === 0) delete store[threadKey];
      else store[threadKey] = remaining;
      writePendingControls(accountId, store);
    }
    return { bubbles, mutated: [] };
  }

  matchedEdits.sort((a, b) => a.rev - b.rev);
  let next = bubbles;
  const mutatedMap = new Map<string, ChatBubble>();

  for (const edit of matchedEdits) {
    const res = applyEditToBubbles(
      next,
      { targetId: edit.targetId, rev: edit.rev, body: edit.body, editedAt: edit.at },
      edit.sender,
      edit.consensusTimestamp,
    );
    if (res.status === "applied" && res.updated) {
      next = res.bubbles;
      mutatedMap.set(res.updated.id ?? edit.targetId, res.updated);
    }
  }

  for (const del of matchedDeletes) {
    const res = applyDeleteToBubbles(
      next,
      { targetId: del.targetId, deletedAt: del.at },
      del.sender,
    );
    if (res.status === "applied" && res.updated) {
      next = res.bubbles;
      mutatedMap.set(res.updated.id ?? del.targetId, res.updated);
    }
  }

  if (remaining.length === 0) {
    delete store[threadKey];
  } else {
    store[threadKey] = remaining;
  }
  writePendingControls(accountId, store);

  return { bubbles: next, mutated: [...mutatedMap.values()] };
}

export function pendingControlStats(accountId: string): { entries: number; bytes: number } {
  const store = readPendingControls(accountId);
  return { entries: totalEntries(store), bytes: totalBytes(store) };
}
