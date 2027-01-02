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

afterEach(() => {
  if (originalTop) Object.defineProperty(window, "top", originalTop);
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  resetHashPackLibraryGuardForTests();
  vi.restoreAllMocks();
});

describe("signed-in app iframe guard", () => {
  it("never treats a framed parent as an answered wallet", async () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    installHashPackLibraryGuard();
    const event = new MessageEvent("message", {
      data: { type: "hedera-iframe-response", metadata: { id: "wallet" } },
      origin: "https://dapp.example",
    });
    Object.defineProperty(event, "source", { value: parent });
    window.dispatchEvent(event);
    expect(iframeParentAnswered()).toBe(false);
    expect(recordedIframeParentOrigin()).toBeNull();
    await expect(waitForIframeParentAnswer(10)).resolves.toBe(false);
  });

  it("drops iframe pairing posts from the signed-in app", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(true, parent);
    const original = window.postMessage;
    const spy = vi.fn();
    window.postMessage = spy as typeof window.postMessage;
    try {
      installHashPackLibraryGuard();
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      window.parent.postMessage({ type: "hedera-iframe-query" }, "*");
      expect(spy).not.toHaveBeenCalled();
    } finally {
      window.postMessage = original;
    }
  });

  it("skips the library init auto-connect", async () => {
    const checkIframeConnect = vi.fn(async () => undefined);
    const connector = { checkIframeConnect };
    guardConnectorIframeAutoConnect(connector);
    await connector.checkIframeConnect();
    expect(checkIframeConnect).not.toHaveBeenCalled();
  });
});
