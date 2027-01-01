import { afterEach, describe, expect, it, vi } from "vitest";
import {
  guardConnectorIframeAutoConnect,
  iframeParentAnswered,
  installHashPackLibraryGuard,
  recordedIframeParentOrigin,
  resetHashPackLibraryGuardForTests,
  waitForIframeParentAnswer,
} from "../src/lib/hashpack-library-guard.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

function setFramed(framed: boolean, parent: object = {}) {
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => (framed ? parent : window),
  });
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: framed ? parent : window,
  });
}

function respond(origin: string, source: unknown) {
  const event = new MessageEvent("message", {
    data: { type: "hedera-iframe-response", metadata: { id: "wallet" } },
    origin,
  });
  Object.defineProperty(event, "source", { value: source });
  window.dispatchEvent(event);
}

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  resetHashPackLibraryGuardForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("iframe parent guard", () => {
  it("records an arbitrary https parent that answers from window.parent", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    installHashPackLibraryGuard();
    respond("https://dapp.example", parent);
    expect(iframeParentAnswered()).toBe(true);
    expect(recordedIframeParentOrigin()).toBe("https://dapp.example");
  });

  it("records an opaque parent origin", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    installHashPackLibraryGuard();
    respond("null", parent);
    expect(iframeParentAnswered()).toBe(true);
    expect(recordedIframeParentOrigin()).toBe("null");
  });

  it("ignores a hedera-iframe-response that is not from window.parent", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    installHashPackLibraryGuard();
    respond("https://dapp.example", {});
    expect(iframeParentAnswered()).toBe(false);
    expect(recordedIframeParentOrigin()).toBeNull();
  });

  it("does not treat an unanswered parent as connected", async () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    installHashPackLibraryGuard();
    vi.useFakeTimers();
    const pending = waitForIframeParentAnswer(1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toBe(false);
    const checkIframeConnect = vi.fn(async () => undefined);
    const connector = { checkIframeConnect };
    guardConnectorIframeAutoConnect(connector);
    await connector.checkIframeConnect();
    expect(checkIframeConnect).not.toHaveBeenCalled();
  });

  it("posts the pairing message to the recorded https parent origin", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    const original = window.postMessage;
    const spy = vi.fn();
    window.postMessage = spy as typeof window.postMessage;
    try {
      installHashPackLibraryGuard();
      respond("https://dapp.example", parent);
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBe("https://dapp.example");
    } finally {
      window.postMessage = original;
    }
  });

  it("uses * for an opaque parent only after that parent answered", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    const original = window.postMessage;
    const spy = vi.fn();
    window.postMessage = spy as typeof window.postMessage;
    try {
      installHashPackLibraryGuard();
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(spy).not.toHaveBeenCalled();
      respond("null", parent);
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "https://evil.example");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBe("*");
    } finally {
      window.postMessage = original;
    }
  });
});
