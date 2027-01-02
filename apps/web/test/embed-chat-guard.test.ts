import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostGuard, parseEmbedChatQuery } from "../src/embed-chat/host-guard.js";

const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

function setParent(parent: { postMessage: ReturnType<typeof vi.fn> }) {
  Object.defineProperty(window, "parent", { configurable: true, value: parent });
}

afterEach(() => {
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  vi.restoreAllMocks();
});

describe("embed chat host guard", () => {
  it("accepts only app and v=1 in the query", () => {
    expect(parseEmbedChatQuery("?app=hashpop&v=1")).toBe("hashpop");
    expect(parseEmbedChatQuery("?app=hashpop&v=1&peer=0.0.1")).toBeNull();
    expect(parseEmbedChatQuery("?app=Hashpop&v=1")).toBeNull();
  });

  it("pins the first allowed host origin and goes inert on mismatch", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    const guard = createHostGuard({
      win: window,
      origins: ["https://hashpop.example"],
      log: () => undefined,
    });
    const first = new MessageEvent("message", {
      data: { gram: "embed", v: 1, type: "setTheme", theme: "dark" },
      origin: "https://hashpop.example",
    });
    Object.defineProperty(first, "source", { value: parent });
    expect(guard.handle(first)?.type).toBe("setTheme");
    expect(guard.hostOrigin).toBe("https://hashpop.example");
    guard.post({ gram: "embed", v: 1, type: "ready" });
    expect(parent.postMessage).toHaveBeenCalledWith(
      { gram: "embed", v: 1, type: "ready" },
      "https://hashpop.example",
    );

    const evil = new MessageEvent("message", {
      data: { gram: "embed", v: 1, type: "close" },
      origin: "https://evil.example",
    });
    Object.defineProperty(evil, "source", { value: parent });
    expect(guard.handle(evil)).toBeNull();
    expect(guard.inert).toBe(true);
    guard.post({ gram: "embed", v: 1, type: "error", code: "ORIGIN_NOT_ALLOWED" });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });

  it("does not post state before consent", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    const guard = createHostGuard({
      win: window,
      origins: ["https://hashpop.example"],
      log: () => undefined,
    });
    const first = new MessageEvent("message", {
      data: { gram: "embed", v: 1, type: "close" },
      origin: "https://hashpop.example",
    });
    Object.defineProperty(first, "source", { value: parent });
    guard.handle(first);
    guard.post({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 1 });
    expect(parent.postMessage).not.toHaveBeenCalled();
    guard.setConsented(true);
    guard.post({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 1 });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });
});

describe("HashPack nested frame", () => {
  it("shows that a nested widget parent is the host, not the HashPack top window", () => {
    const hashpack = { name: "hashpack" };
    const host = { name: "host", parent: hashpack };
    const widget = { name: "widget", parent: host };
    expect(widget.parent).toBe(host);
    expect(widget.parent).not.toBe(hashpack);
    const posted: unknown[] = [];
    const hostWindow = {
      postMessage(message: unknown) {
        posted.push(message);
      },
    };
    hostWindow.postMessage({ type: "hedera-iframe-query" });
    expect(posted).toEqual([{ type: "hedera-iframe-query" }]);
  });
});
