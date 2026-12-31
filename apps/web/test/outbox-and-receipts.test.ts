import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOutboxForAccount,
  enqueueOutbox,
  flushOutbox,
  OUTBOX_WAIT_TIMEOUT_MS,
  outboxBubble,
  outboxFor,
} from "../src/lib/send-outbox.js";
import {
  applyReceiptEvent,
  clearReceiptsStore,
  getTopicReceipts,
  readReceiptsEnabled,
  resolveReceiptState,
  seenByForMessage,
  setReadReceiptsEnabledForTest,
} from "../src/lib/read-receipts.js";
import { readGramSettings, writeGramSettings } from "../src/lib/gram-settings.js";
import {
  enqueuePendingRevoke,
  pendingRevokesFor,
  removePendingRevoke,
} from "../src/lib/pending-revokes.js";
import { useSession } from "../src/state/session.js";
import type { ChatService } from "../src/lib/chat-service.js";

const ME = "0.0.9690555";
const PEER = "0.0.10857167";
const TOPIC = "0.0.1000001";

beforeEach(() => {
  localStorage.clear();
  clearReceiptsStore();
  clearOutboxForAccount(ME);
  useSession.getState().setSession({ accountId: ME } as never);
});

afterEach(() => {
  vi.useRealTimers();
  setReadReceiptsEnabledForTest(null);
  clearReceiptsStore();
  clearOutboxForAccount(ME);
  useSession.getState().setSession(null);
});

describe("send-outbox waiting-wallet, timeout, and missing-MLS recovery", () => {
  it("transitions to waiting-wallet when device link is pending and times out to failed", async () => {
    vi.useFakeTimers();
    const chat = {
      deviceLinkPending: () => true,
      isThreadReady: () => false,
      sendText: vi.fn(),
    } as unknown as ChatService;

    const item = enqueueOutbox(ME, PEER, "hello");
    await flushOutbox(chat, ME, PEER);

    const queued = outboxFor(ME, PEER);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.status).toBe("waiting-wallet");
    expect(outboxBubble(ME, queued[0]!).waitingWallet).toBe(true);
    expect(outboxBubble(ME, queued[0]!).sending).toBe(false);

    await vi.advanceTimersByTimeAsync(OUTBOX_WAIT_TIMEOUT_MS + 2000);
    const after = outboxFor(ME, PEER);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(item.id);
    expect(after[0]?.status).toBe("failed");
    expect(after[0]?.error).toMatch(/timed out/i);
  });

  it("calls openPeer when a known DM placeholder has no local MLS state and then delivers", async () => {
    let mlsReady = false;
    const sendText = vi.fn(async (_peer: string, text: string, id?: string) => ({
      id: id ?? "m1",
      from: ME,
      text,
    }));
    const openPeer = vi.fn(async () => {
      mlsReady = true;
      return { topicId: "0.0.555", status: "ready" };
    });
    const chat = {
      deviceLinkPending: () => false,
      hasKnownDm: () => true,
      hasActiveDm: () => true,
      ensureDmMls: vi.fn(async () => mlsReady),
      openPeer,
      isThreadReady: () => mlsReady,
      sendText,
    } as unknown as ChatService;

    enqueueOutbox(ME, PEER, "after relink");
    await flushOutbox(chat, ME, PEER);

    expect(openPeer).toHaveBeenCalledWith(PEER);
    expect(sendText).toHaveBeenCalledWith(PEER, "after relink", expect.any(String));
    expect(outboxFor(ME, PEER)).toHaveLength(0);
  });
});

describe("read receipts (PR #70 contract + C3/C4/C5)", () => {
  it("tracks delivered and monotonic seen watermarks via WS receipt events for DMs and groups", () => {
    expect(readReceiptsEnabled()).toBe(true);
    const msg = { delivered: true, sequence: 10, topicId: TOPIC };
    expect(resolveReceiptState(msg, { mine: true, topicId: TOPIC, myAccountId: ME })).toBe("delivered");

    applyReceiptEvent({
      type: "receipt",
      conversationId: "conv-1",
      topicId: TOPIC,
      account: PEER,
      deliveredSeq: 10,
      seenSeq: 10,
      updatedAt: "2026-12-31T18:00:00.000Z",
    });
    expect(resolveReceiptState(msg, { mine: true, topicId: TOPIC, myAccountId: ME })).toBe("seen");
    expect(seenByForMessage(msg, TOPIC, ME)).toEqual([PEER]);

    // C5: Removed member's orphan receipt is excluded when allowedMembers is provided.
    applyReceiptEvent({
      type: "receipt",
      conversationId: "conv-1",
      topicId: TOPIC,
      account: "0.0.99999",
      deliveredSeq: 12,
      seenSeq: 12,
      updatedAt: "2026-12-31T18:01:00.000Z",
    });
    const currentGroupMembers = [ME, PEER, "0.0.333"];
    expect(seenByForMessage(msg, TOPIC, ME, currentGroupMembers)).toEqual([PEER]);
    expect(
      resolveReceiptState(msg, {
        mine: true,
        isGroup: true,
        otherMemberCount: 2,
        topicId: TOPIC,
        myAccountId: ME,
        allowedMembers: currentGroupMembers,
      }),
    ).toBe("delivered");

    // Once active member 0.0.333 sees it, group flips to seen.
    applyReceiptEvent({
      type: "receipt",
      conversationId: "conv-1",
      topicId: TOPIC,
      account: "0.0.333",
      deliveredSeq: 12,
      seenSeq: 12,
      updatedAt: "2026-12-31T18:02:00.000Z",
    });
    expect(
      resolveReceiptState(msg, {
        mine: true,
        isGroup: true,
        otherMemberCount: 2,
        topicId: TOPIC,
        myAccountId: ME,
        allowedMembers: currentGroupMembers,
      }),
    ).toBe("seen");
    expect(seenByForMessage(msg, TOPIC, ME, currentGroupMembers)).toEqual([PEER, "0.0.333"]);

    // C4: clearReceiptsStore wipes in-memory receipt metadata on sign-out / account switch.
    clearReceiptsStore();
    expect(Object.keys(getTopicReceipts(TOPIC))).toHaveLength(0);

    // Feature flag off hides indicators.
    setReadReceiptsEnabledForTest(false);
    expect(resolveReceiptState(msg, { mine: true, topicId: TOPIC, myAccountId: ME })).toBe("none");
  });

  it("C3: supports opting out of sending read receipts in settings", () => {
    expect(readGramSettings(ME).sendReadReceipts).toBe(true);
    writeGramSettings(ME, { sendReadReceipts: false });
    expect(readGramSettings(ME).sendReadReceipts).toBe(false);
  });

  it("C6: pending-revokes queue isolates queued revokes per account", () => {
    enqueuePendingRevoke({ accountId: ME, deviceId: "dev-a", envelope: "env-a", queuedAt: "2026-12-31T00:00:00Z" });
    enqueuePendingRevoke({ accountId: PEER, deviceId: "dev-b", envelope: "env-b", queuedAt: "2026-12-31T00:00:00Z" });
    expect(pendingRevokesFor(ME).map((r) => r.deviceId)).toEqual(["dev-a"]);
    expect(pendingRevokesFor(PEER).map((r) => r.deviceId)).toEqual(["dev-b"]);
    removePendingRevoke(ME, "dev-a");
    expect(pendingRevokesFor(ME)).toEqual([]);
    expect(pendingRevokesFor(PEER).map((r) => r.deviceId)).toEqual(["dev-b"]);
  });

  it("treats seenSeq null as delivered-only (reciprocal opt-out) and lets a later null hide an earlier seen", () => {
    const msg = { delivered: true, sequence: 10, topicId: TOPIC };
    applyReceiptEvent({
      type: "receipt",
      conversationId: "conv-1",
      topicId: TOPIC,
      account: PEER,
      deliveredSeq: 10,
      seenSeq: null,
      updatedAt: "2026-12-31T18:00:00.000Z",
    });
    expect(resolveReceiptState(msg, { mine: true, topicId: TOPIC, myAccountId: ME })).toBe("delivered");
    expect(seenByForMessage(msg, TOPIC, ME)).toEqual([]);

    applyReceiptEvent({
      type: "receipt",
      conversationId: "conv-1",
      topicId: TOPIC,
      account: PEER,
      deliveredSeq: 10,
      seenSeq: 10,
      updatedAt: "2026-12-31T18:01:00.000Z",
    });
    expect(resolveReceiptState(msg, { mine: true, topicId: TOPIC, myAccountId: ME })).toBe("seen");

    applyReceiptEvent({
      type: "receipt",
      conversationId: "conv-1",
      topicId: TOPIC,
      account: PEER,
      deliveredSeq: 10,
      seenSeq: null,
      updatedAt: "2026-12-31T18:02:00.000Z",
    });
    expect(resolveReceiptState(msg, { mine: true, topicId: TOPIC, myAccountId: ME })).toBe("delivered");
  });
});
