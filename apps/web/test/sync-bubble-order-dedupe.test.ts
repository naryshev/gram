import { describe, expect, it } from "vitest";
import { mergeChatBubbles, sameBubbleBySequence, sortChatBubbles } from "../src/lib/bubbles.js";
import { createGroupSystemEventBubble } from "../src/lib/group-settings.js";
import type { ChatBubble } from "../src/lib/chat-service.js";

describe("deterministic bubble ordering and sequence deduplication", () => {
  it("orders out-of-order committed bubbles by topic sequence even when local send arrived first", () => {
    const localSend: ChatBubble = {
      id: "m-20",
      from: "0.0.100",
      text: "my reply",
      sequence: 20,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000020.000000000",
    };
    const peerEarlier: ChatBubble = {
      id: "m-19",
      from: "0.0.200",
      text: "peer question",
      sequence: 19,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000019.000000000",
    };
    const merged = mergeChatBubbles([localSend], [peerEarlier]);
    expect(merged.map((b) => b.sequence)).toEqual([19, 20]);
    expect(merged.map((b) => b.id)).toEqual(["m-19", "m-20"]);
  });

  it("places committed peer messages ahead of uncommitted optimistic sends", () => {
    const optimistic: ChatBubble = {
      id: "opt-1",
      from: "0.0.100",
      text: "sending now",
      sending: true,
    };
    const committedPeer: ChatBubble = {
      id: "peer-5",
      from: "0.0.200",
      text: "arrived from relay",
      sequence: 5,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000005.000000000",
    };
    const merged = mergeChatBubbles([optimistic], [committedPeer]);
    expect(merged.map((b) => b.id)).toEqual(["peer-5", "opt-1"]);
  });

  it("compares consensusTimestamp numerically rather than lexicographically", () => {
    const earlier: ChatBubble = {
      id: "ts-1",
      from: "0.0.100",
      text: "earlier",
      consensusTimestamp: "999999999.500000000",
    };
    const later: ChatBubble = {
      id: "ts-2",
      from: "0.0.200",
      text: "later",
      consensusTimestamp: "1700000000.100000000",
    };
    const sorted = sortChatBubbles([later, earlier]);
    expect(sorted.map((b) => b.id)).toEqual(["ts-1", "ts-2"]);
  });

  it("deduplicates by (topicId, sequence) when message ids are absent or mismatched across sources", () => {
    const first: ChatBubble = {
      from: "0.0.200",
      text: "hello",
      sequence: 42,
      topicId: "0.0.9000",
    };
    const second: ChatBubble = {
      id: "server-id-42",
      from: "0.0.200",
      text: "hello",
      sequence: 42,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000042.000000000",
      delivered: true,
    };
    const merged = mergeChatBubbles([first], [second]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("server-id-42");
    expect(merged[0]?.delivered).toBe(true);
    expect(merged[0]?.sequence).toBe(42);
  });

  it("clears optimistic sending flags when committed copy merges by id", () => {
    const optimistic: ChatBubble = {
      id: "same-id",
      from: "0.0.100",
      text: "hi",
      sending: true,
      waitingWallet: true,
    };
    const committed: ChatBubble = {
      id: "same-id",
      from: "0.0.100",
      text: "hi",
      sequence: 7,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000007.000000000",
      delivered: true,
    };
    const merged = mergeChatBubbles([optimistic], [committed]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.sending).toBe(false);
    expect(merged[0]?.waitingWallet).toBe(false);
    expect(merged[0]?.delivered).toBe(true);
    expect(merged[0]?.topicId).toBe("0.0.9000");
  });

  it("N1: keeps both distinct messages when a relay repeats lastSeq (different id, sender, ts, or missing topicId)", () => {
    const msgA: ChatBubble = {
      id: "msg-a",
      from: "0.0.200",
      text: "first message",
      sequence: 77,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000077.000000001",
    };
    const msgBDiffId: ChatBubble = {
      id: "msg-b",
      from: "0.0.200",
      text: "second message with repeated seq",
      sequence: 77,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000077.000000001",
    };
    const msgCDiffSender: ChatBubble = {
      from: "0.0.300",
      text: "other sender same seq",
      sequence: 77,
      topicId: "0.0.9000",
    };
    const msgDDiffTs: ChatBubble = {
      from: "0.0.200",
      text: "different consensus ts",
      sequence: 77,
      topicId: "0.0.9000",
      consensusTimestamp: "1700000077.000000002",
    };
    const msgENoTopic: ChatBubble = {
      from: "0.0.200",
      text: "missing topicId",
      sequence: 77,
    };

    const mergedDiffId = mergeChatBubbles([msgA], [msgBDiffId]);
    expect(mergedDiffId).toHaveLength(2);
    expect(mergedDiffId.map((b) => b.text)).toEqual(["first message", "second message with repeated seq"]);

    expect(sameBubbleBySequence(msgA, msgCDiffSender)).toBe(false);
    expect(sameBubbleBySequence(msgA, msgDDiffTs)).toBe(false);
    expect(sameBubbleBySequence(msgA, msgENoTopic)).toBe(false);
    expect(mergeChatBubbles([msgA], [msgCDiffSender])).toHaveLength(2);
    expect(mergeChatBubbles([msgA], [msgDDiffTs])).toHaveLength(2);
    expect(mergeChatBubbles([msgA], [msgENoTopic])).toHaveLength(2);
  });

  it("N2: rejects unbounded seconds strings (>20 digits) in consensusTimestamp without expensive BigInt parsing", () => {
    const hugeTs: ChatBubble = {
      id: "huge",
      from: "0.0.100",
      text: "tampered ts",
      consensusTimestamp: `${"9".repeat(500)}.000000000`,
    };
    const normal: ChatBubble = {
      id: "normal",
      from: "0.0.200",
      text: "normal",
      consensusTimestamp: "1700000000.000000000",
    };
    // Invalid >20-digit seconds returns null from parseConsensusTs, preserving input order safely
    const sorted = sortChatBubbles([hugeTs, normal]);
    expect(sorted.map((b) => b.id)).toEqual(["huge", "normal"]);
  });

  it("N3: stamps local group settings notices with consensusTimestamp so they stay in chronological order", () => {
    const notice = createGroupSystemEventBubble("0.0.100", "group-name", "Builders");
    expect(notice.consensusTimestamp).toMatch(/^\d+\.\d{9}$/);
    const sec = Number(notice.consensusTimestamp!.split(".")[0]);
    const earlier: ChatBubble = {
      id: "earlier",
      from: "0.0.200",
      text: "before rename",
      sequence: 1,
      topicId: "0.0.9000",
      consensusTimestamp: `${sec - 10}.000000000`,
    };
    const later: ChatBubble = {
      id: "later",
      from: "0.0.200",
      text: "after rename",
      sequence: 2,
      topicId: "0.0.9000",
      consensusTimestamp: `${sec + 10}.000000000`,
    };
    const sorted = sortChatBubbles([later, notice, earlier]);
    expect(sorted.map((b) => b.id)).toEqual(["earlier", notice.id, "later"]);
  });
});
