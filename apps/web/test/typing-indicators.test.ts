import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TYPING_EXPIRY_MS,
  TYPING_IDLE_MS,
  TYPING_THROTTLE_MS,
  TypingIndicators,
  typingLabel,
} from "../src/lib/typing.js";
import type { WsTypingClientMessage, WsTypingEvent } from "@gram/api-client";

describe("typing indicators", () => {
  let sent: WsTypingClientMessage[];
  let enabled: boolean;
  let typing: TypingIndicators;

  beforeEach(async () => {
    vi.useFakeTimers();
    sent = [];
    enabled = true;
    typing = new TypingIndicators("0.0.1", {
      topicFor: (key) => (key === "missing" ? null : key === "group" ? "0.0.20" : "0.0.10"),
      send: (message) => {
        sent.push(message);
        return true;
      },
      loadSetting: async () => enabled,
    });
    await typing.refreshSetting(true);
  });

  afterEach(() => {
    typing.dispose();
    vi.useRealTimers();
  });

  const states = () => sent.map((m) => m.state);
  const incoming = (account: string, state: "start" | "stop" = "start"): WsTypingEvent => ({
    type: "typing",
    conversationId: "conv",
    topicId: "0.0.10",
    account,
    state,
  });

  it("throttles starts and sends stop after five seconds of inactivity", () => {
    typing.input("dm", "h");
    typing.input("dm", "he");
    vi.advanceTimersByTime(TYPING_THROTTLE_MS - 1);
    typing.input("dm", "hel");
    expect(states()).toEqual(["start"]);

    vi.advanceTimersByTime(1);
    typing.input("dm", "hell");
    expect(states()).toEqual(["start", "start"]);

    typing.input("group", "x");
    expect(sent[2]).toEqual({ type: "typing", topicId: "0.0.20", state: "start" });

    vi.advanceTimersByTime(TYPING_IDLE_MS - 1);
    expect(states()).toEqual(["start", "start", "start"]);
    vi.advanceTimersByTime(1);
    expect(states()).toEqual(["start", "start", "start", "stop", "stop"]);
  });

  it("stops on send, blur, or clearing the composer without repeating stop", () => {
    typing.input("dm", "hello");
    typing.stop("dm");
    typing.stop("dm");
    typing.input("dm", "");
    expect(states()).toEqual(["start", "stop"]);

    typing.input("dm", "again");
    typing.input("dm", "");
    vi.advanceTimersByTime(TYPING_IDLE_MS);
    expect(states()).toEqual(["start", "stop"]);

    typing.input("dm", "resumed");
    expect(states()).toEqual(["start", "stop", "start"]);
    typing.input("dm", "");
    expect(states()).toEqual(["start", "stop", "start", "stop"]);

    typing.input("missing", "hello");
    expect(sent).toHaveLength(4);
  });

  it("refreshes received indicators and expires them after six seconds", () => {
    typing.receive(incoming("0.0.1"));
    expect(typing.get("dm")).toEqual([]);

    typing.receive(incoming("0.0.2"));
    typing.receive(incoming("0.0.3"));
    vi.advanceTimersByTime(4000);
    typing.receive(incoming("0.0.2"));
    vi.advanceTimersByTime(2000);
    expect(typing.get("dm")).toEqual(["0.0.2"]);
    vi.advanceTimersByTime(TYPING_EXPIRY_MS - 2000);
    expect(typing.get("dm")).toEqual([]);

    typing.receive(incoming("0.0.2"));
    typing.receive(incoming("0.0.2", "stop"));
    expect(typing.get("dm")).toEqual([]);
  });

  it("neither sends nor shows typing when the account setting is off", async () => {
    typing.receive(incoming("0.0.2"));
    typing.input("dm", "hello");
    typing.stop("dm");
    sent.length = 0;

    enabled = false;
    await typing.refreshSetting(true);
    expect(typing.get("dm")).toEqual([]);
    typing.input("dm", "hidden");
    typing.stop("dm");
    typing.receive(incoming("0.0.3"));
    expect(typing.get("dm")).toEqual([]);
    expect(sent).toEqual([]);

    enabled = true;
    await typing.refreshSetting(true);
    expect(typing.get("dm")).toEqual([]);
    typing.receive(incoming("0.0.3"));
    expect(typing.get("dm")).toEqual(["0.0.3"]);
  });

  it("formats one, two, and several typists", () => {
    const names: Record<string, string> = { a: "o.o", b: "Alice", c: "Bob" };
    const name = (id: string) => names[id] ?? id;
    expect(typingLabel([], name)).toBe("");
    expect(typingLabel(["a"], name)).toBe("o.o is typing…");
    expect(typingLabel(["a", "b"], name)).toBe("o.o and Alice are typing");
    expect(typingLabel(["a", "b", "c"], name)).toBe("Several people are typing");
  });
});
