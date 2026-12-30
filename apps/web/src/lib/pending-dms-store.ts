import { useSyncExternalStore } from "react";
import type { PendingDmIncoming, PendingDmOutgoing } from "@gram/api-client";
import type { AccountId } from "@gram/protocol";
import { parseAccountId } from "./account.js";
import type { ChatService } from "./chat-service.js";
import type { PendingDmQueueMap, QueuedPendingMessage } from "./pending-dms.js";

export interface OutgoingPendingDmEntry {
  id: string | null;
  recipient: AccountId;
  serverCount: number;
  localMessages: QueuedPendingMessage[];
  recipientReady: boolean;
  firstAt: string | null;
  lastAt: string | null;
}

export interface PendingDmsSnapshot {
  accountId: AccountId | null;
  outgoing: Record<AccountId, OutgoingPendingDmEntry>;
  incoming: PendingDmIncoming[];
  notOnGram: Record<AccountId, true>;
  /** Stored encrypted queue exists but could not be decrypted (fail closed). */
  queueLocked: boolean;
}

const EMPTY_SNAPSHOT: PendingDmsSnapshot = {
  accountId: null,
  outgoing: {},
  incoming: [],
  notOnGram: {},
  queueLocked: false,
};

let snapshot: PendingDmsSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getPendingDmsSnapshot(): PendingDmsSnapshot {
  return snapshot;
}

export function subscribePendingDms(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePendingDms(accountId: AccountId | null | undefined): PendingDmsSnapshot {
  const current = useSyncExternalStore(
    subscribePendingDms,
    getPendingDmsSnapshot,
    getPendingDmsSnapshot,
  );
  if (!accountId || current.accountId !== accountId) {
    return EMPTY_SNAPSHOT;
  }
  return current;
}

/**
 * Switch the active account namespace. Drops all previous account state immediately
 * so no pending DM metadata or queued messages can ever leak across accounts.
 */
export function setPendingDmsAccount(accountId: AccountId | null): void {
  if (snapshot.accountId === accountId) return;
  snapshot = accountId
    ? { accountId, outgoing: {}, incoming: [], notOnGram: {}, queueLocked: false }
    : EMPTY_SNAPSHOT;
  emit();
}

export function resetPendingDmsStore(): void {
  snapshot = EMPTY_SNAPSHOT;
  emit();
}

export function setPendingQueueLocked(accountId: AccountId, locked: boolean): void {
  if (snapshot.accountId !== accountId) return;
  if (snapshot.queueLocked === locked) return;
  snapshot = { ...snapshot, queueLocked: locked };
  emit();
}

export function removeIncomingPending(accountId: AccountId, sender: AccountId): void {
  if (snapshot.accountId !== accountId) return;
  const incoming = snapshot.incoming.filter((item) => item.sender !== sender);
  if (incoming.length === snapshot.incoming.length) return;
  snapshot = { ...snapshot, incoming };
  emit();
}

export function markPeerNotOnGram(accountId: AccountId, peer: AccountId, notOnGram: boolean): void {
  if (snapshot.accountId !== accountId) return;
  const already = Boolean(snapshot.notOnGram[peer]);
  if (already === notOnGram) return;
  const nextNotOnGram = { ...snapshot.notOnGram };
  if (notOnGram) nextNotOnGram[peer] = true;
  else delete nextNotOnGram[peer];
  snapshot = { ...snapshot, notOnGram: nextNotOnGram };
  emit();
}

export function setLocalPendingQueueSnapshot(
  accountId: AccountId,
  queue: PendingDmQueueMap,
): void {
  if (snapshot.accountId !== accountId) return;
  const nextOutgoing: Record<AccountId, OutgoingPendingDmEntry> = {};
  for (const [peer, entry] of Object.entries(snapshot.outgoing)) {
    const localMessages = queue[peer] ?? [];
    if (localMessages.length > 0 || entry.serverCount > 0) {
      nextOutgoing[peer] = { ...entry, localMessages };
    }
  }
  for (const [peer, localMessages] of Object.entries(queue)) {
    if (localMessages.length === 0) continue;
    if (!nextOutgoing[peer]) {
      nextOutgoing[peer] = {
        id: null,
        recipient: peer,
        serverCount: localMessages.length,
        localMessages,
        recipientReady: false,
        firstAt: localMessages[0]?.sentAt ?? null,
        lastAt: localMessages[localMessages.length - 1]?.sentAt ?? null,
      };
    }
  }
  snapshot = { ...snapshot, outgoing: nextOutgoing };
  emit();
}

export function setServerPendingDmsSnapshot(
  accountId: AccountId,
  serverOutgoing: readonly PendingDmOutgoing[],
  serverIncoming: readonly PendingDmIncoming[],
): void {
  if (snapshot.accountId !== accountId) return;
  const nextOutgoing: Record<AccountId, OutgoingPendingDmEntry> = {};
  const serverByPeer = new Map<AccountId, PendingDmOutgoing>();
  for (const row of serverOutgoing) {
    serverByPeer.set(row.recipient, row);
  }

  for (const [peer, existing] of Object.entries(snapshot.outgoing)) {
    const server = serverByPeer.get(peer);
    if (server) {
      nextOutgoing[peer] = {
        id: server.id,
        recipient: peer,
        serverCount: server.count,
        localMessages: existing.localMessages,
        recipientReady: server.recipientReady,
        firstAt: server.firstAt,
        lastAt: server.lastAt,
      };
      serverByPeer.delete(peer);
    } else if (existing.localMessages.length > 0) {
      nextOutgoing[peer] = {
        ...existing,
        id: null,
        serverCount: existing.localMessages.length,
        recipientReady: false,
      };
    }
  }

  for (const [peer, server] of serverByPeer.entries()) {
    nextOutgoing[peer] = {
      id: server.id,
      recipient: peer,
      serverCount: server.count,
      localMessages: [],
      recipientReady: server.recipientReady,
      firstAt: server.firstAt,
      lastAt: server.lastAt,
    };
  }

  const nextNotOnGram = { ...snapshot.notOnGram };
  for (const row of serverOutgoing) {
    if (row.recipientReady) delete nextNotOnGram[row.recipient];
  }

  snapshot = {
    ...snapshot,
    outgoing: nextOutgoing,
    incoming: [...serverIncoming],
    notOnGram: nextNotOnGram,
  };
  emit();
}

export function recordOutgoingPendingMessage(
  accountId: AccountId,
  peer: AccountId,
  message: QueuedPendingMessage,
  serverRow?: PendingDmOutgoing | null,
): void {
  if (snapshot.accountId !== accountId) return;
  const existing = snapshot.outgoing[peer];
  const localMessages = existing
    ? existing.localMessages.some((m) => m.id === message.id)
      ? existing.localMessages
      : [...existing.localMessages, message].sort((a, b) => a.sentAt.localeCompare(b.sentAt))
    : [message];
  const nextEntry: OutgoingPendingDmEntry = {
    id: serverRow?.id ?? existing?.id ?? null,
    recipient: peer,
    serverCount: serverRow?.count ?? Math.max(existing?.serverCount ?? 0, localMessages.length),
    localMessages,
    recipientReady: serverRow?.recipientReady ?? existing?.recipientReady ?? false,
    firstAt: serverRow?.firstAt ?? existing?.firstAt ?? message.sentAt,
    lastAt: serverRow?.lastAt ?? message.sentAt,
  };
  snapshot = {
    ...snapshot,
    outgoing: { ...snapshot.outgoing, [peer]: nextEntry },
    notOnGram: { ...snapshot.notOnGram, [peer]: true },
  };
  emit();
}

export function clearOutgoingPendingForPeer(
  accountId: AccountId,
  peer: AccountId,
  remainingLocal: QueuedPendingMessage[] = [],
): void {
  if (snapshot.accountId !== accountId) return;
  const nextOutgoing = { ...snapshot.outgoing };
  if (remainingLocal.length > 0) {
    const existing = nextOutgoing[peer];
    nextOutgoing[peer] = {
      id: existing?.id ?? null,
      recipient: peer,
      serverCount: remainingLocal.length,
      localMessages: remainingLocal,
      recipientReady: false,
      firstAt: remainingLocal[0]?.sentAt ?? null,
      lastAt: remainingLocal[remainingLocal.length - 1]?.sentAt ?? null,
    };
  } else {
    delete nextOutgoing[peer];
  }
  const nextNotOnGram = { ...snapshot.notOnGram };
  delete nextNotOnGram[peer];
  snapshot = { ...snapshot, outgoing: nextOutgoing, notOnGram: nextNotOnGram };
  emit();
}

/**
 * Open a 1:1 DM with `peerRaw` immediately from any "Message" button.
 * - Rejects non-native / 0x addresses.
 * - Preserves verifyDirectoryBinding() via openPeer when the peer is on Gram.
 * - If the peer isn't on Gram yet (no verified binding, no active device, or no KeyPackage),
 *   never errors and never routes through friend requests: marks them as a pending-DM target
 *   so the chat view opens immediately with the "isn't on Gram yet" banner.
 */
export async function openOrStartDm(
  chat: ChatService,
  selfAccountId: AccountId,
  peerRaw: string,
): Promise<{ ok: true; accountId: AccountId; pending: boolean } | { ok: false; message: string }> {
  const parsed = parseAccountId(peerRaw);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  if (parsed.accountId === selfAccountId) {
    await chat.openSelf().catch(() => null);
    return { ok: true, accountId: selfAccountId, pending: false };
  }
  setPendingDmsAccount(selfAccountId);
  // An existing DM with this peer means they are on Gram, whatever a directory
  // lookup says (it can fail transiently). Open the real DM.
  if (chat.hasKnownDm?.(parsed.accountId)) {
    try {
      const opened = await chat.openPeer(parsed.accountId);
      if (opened.topicId) {
        markPeerNotOnGram(selfAccountId, parsed.accountId, false);
        return { ok: true, accountId: parsed.accountId, pending: false };
      }
    } catch {
      // Fall through to the directory lookup.
    }
  }
  try {
    const lookup = await chat.lookupWallet(parsed.accountId);
    if (lookup.gramDeviceActive) {
      const opened = await chat.openPeer(parsed.accountId);
      if (opened.topicId) {
        markPeerNotOnGram(selfAccountId, parsed.accountId, false);
        return { ok: true, accountId: parsed.accountId, pending: false };
      }
    }
  } catch {
    // Peer may not exist in directory or API may be temporarily unreachable;
    // still open the 1:1 chat in pending mode rather than blocking the user.
  }
  markPeerNotOnGram(selfAccountId, parsed.accountId, true);
  return { ok: true, accountId: parsed.accountId, pending: true };
}
