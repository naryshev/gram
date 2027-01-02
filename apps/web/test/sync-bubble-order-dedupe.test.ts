import { describe, expect, it } from "vitest";
import { mergeChatBubbles, sortChatBubbles } from "../src/lib/bubbles.js";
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
});
