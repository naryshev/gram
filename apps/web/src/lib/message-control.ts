import type { AccountId } from "@gram/protocol";
import type { DeleteAppMessage, EditAppMessage } from "./app-message.js";
import type { ChatBubble, MessageEditRevision } from "./chat-service.js";
import { purgeDeletedBubble, sentAtFromBubble } from "./message-ux.js";

const PENDING_CONTROLS_PREFIX = "gram-pending-controls:";
const MAX_PENDING_PER_THREAD = 200;

export type PendingControl =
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

type PendingControlStore = Record<string, PendingControl[]>;

export function pendingControlsStorageKey(accountId: string): string {
  return `${PENDING_CONTROLS_PREFIX}${accountId}`;
}

export function readPendingControls(accountId: string): PendingControlStore {
  try {
    const raw = localStorage.getItem(pendingControlsStorageKey(accountId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as PendingControlStore;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writePendingControls(accountId: string, store: PendingControlStore): void {
  localStorage.setItem(pendingControlsStorageKey(accountId), JSON.stringify(store));
}

export function clearPendingControls(accountId: string): void {
  localStorage.removeItem(pendingControlsStorageKey(accountId));
}

export function matchesTargetId(bubble: ChatBubble, targetId: string): boolean {
  if (!targetId) return false;
  if (bubble.id && bubble.id === targetId) return true;
  if (bubble.consensusTimestamp) {
    if (bubble.consensusTimestamp === targetId) return true;
    if (`ts:${bubble.consensusTimestamp}` === targetId) return true;
  }
  return false;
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

/**
 * Apply an MLS-authenticated edit control message to a thread's bubbles.
 *
 * Security invariants:
 * - `authenticatedSender` MUST come from the MLS leaf credential (`decoded.sender`),
 *   never from any field in the plaintext payload.
 * - Rejected if `authenticatedSender !== target.from`.
 * - Rejected if `target.deleted` is true.
 * - Rejected if `edit.rev <= (target.editRev ?? 0)`.
 */
export function applyEditToBubbles(
  bubbles: ChatBubble[],
  edit: Pick<EditAppMessage, "targetId" | "rev" | "body" | "editedAt">,
  authenticatedSender: AccountId,
  controlConsensusTimestamp?: string,
): { bubbles: ChatBubble[]; status: "applied" | "rejected" | "not-found"; updated?: ChatBubble } {
  const index = bubbles.findIndex((item) => matchesTargetId(item, edit.targetId));
  if (index < 0) return { bubbles, status: "not-found" };
  const target = bubbles[index]!;
  if (target.from !== authenticatedSender) return { bubbles, status: "rejected" };
  if (target.deleted || target.systemEvent) return { bubbles, status: "rejected" };
  if (!Number.isInteger(edit.rev) || edit.rev <= (target.editRev ?? 0)) {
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
 * - Rejected if `authenticatedSender !== target.from`.
 * - Keeps the bubble at the exact same array index, with original `id`, `sentAt`,
 *   and `consensusTimestamp`, while purging original content and all edit revisions.
 */
export function applyDeleteToBubbles(
  bubbles: ChatBubble[],
  del: Pick<DeleteAppMessage, "targetId" | "deletedAt">,
  authenticatedSender: AccountId,
): { bubbles: ChatBubble[]; status: "applied" | "rejected" | "not-found"; updated?: ChatBubble } {
  const index = bubbles.findIndex((item) => matchesTargetId(item, del.targetId));
  if (index < 0) return { bubbles, status: "not-found" };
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
 */
export function bufferPendingControl(
  accountId: string,
  threadKey: string,
  control: PendingControl,
): void {
  const store = readPendingControls(accountId);
  const list = [...(store[threadKey] ?? [])];
  const duplicate = list.some(
    (item) =>
      item.kind === control.kind &&
      item.targetId === control.targetId &&
      item.sender === control.sender &&
      (item.kind === "delete" || (control.kind === "edit" && item.rev === control.rev)),
  );
  if (duplicate) return;
  list.push(control);
  store[threadKey] = list.slice(-MAX_PENDING_PER_THREAD);
  writePendingControls(accountId, store);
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
    const found = bubbles.some((bubble) => matchesTargetId(bubble, item.targetId));
    if (!found) {
      remaining.push(item);
    } else if (item.kind === "edit") {
      matchedEdits.push(item);
    } else {
      matchedDeletes.push(item);
    }
  }

  if (matchedEdits.length === 0 && matchedDeletes.length === 0) {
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
