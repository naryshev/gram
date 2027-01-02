import { afterEach, describe, expect, it, vi } from "vitest";
import {
  embedConsentGranted,
  embedParentAnswered,
  embedParentOriginChanged,
  grantEmbedConsent,
  installEmbedIframeGuard,
  pinnedEmbedParentOrigin,
  replayEmbedParentAnswer,
  resetEmbedIframeGuardForTests,
  waitForEmbedParentAnswer,
} from "../src/embed/iframe-guard.js";
import { pairingTargetOrigin } from "../src/embed/parent-origin.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

function setFramed(parent: object) {
  Object.defineProperty(window, "top", { configurable: true, get: () => parent });
  Object.defineProperty(window, "parent", { configurable: true, value: parent });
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
  resetEmbedIframeGuardForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("embed iframe pairing guard", () => {
  it("does not query or pair before consent", async () => {
    const posted = vi.fn();
    const parent = { postMessage: posted };
    setFramed(parent);
    const original = window.postMessage;
    window.postMessage = posted as typeof window.postMessage;
    try {
      installEmbedIframeGuard();
      expect(embedConsentGranted()).toBe(false);
      window.parent.postMessage({ type: "hedera-iframe-query" }, "*");
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(posted).not.toHaveBeenCalled();
      vi.useFakeTimers();
      const pending = waitForEmbedParentAnswer(50);
      await vi.advanceTimersByTimeAsync(50);
      await expect(pending).resolves.toBe(false);
      expect(posted).not.toHaveBeenCalled();
    } finally {
      window.postMessage = original;
    }
  });

  it("ignores a response without metadata", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(parent);
    installEmbedIframeGuard();
    grantEmbedConsent();
    const event = new MessageEvent("message", {
      data: { type: "hedera-iframe-response" },
      origin: "https://wallet.example",
    });
    Object.defineProperty(event, "source", { value: parent });
    window.dispatchEvent(event);
    expect(embedParentAnswered()).toBe(false);
    expect(pinnedEmbedParentOrigin()).toBeNull();
  });

  it("clears the wallet-connect allow flag when consent is revoked", async () => {
    const { revokeEmbedConsent } = await import("../src/embed/iframe-guard.js");
    grantEmbedConsent();
    expect((globalThis as { __gramAllowIframeWallet?: boolean }).__gramAllowIframeWallet).toBe(
      true,
    );
    revokeEmbedConsent();
    expect((globalThis as { __gramAllowIframeWallet?: boolean }).__gramAllowIframeWallet).toBe(
      false,
    );
  });

  it("replays a one-time parent answer after the wallet library starts listening", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(parent);
    installEmbedIframeGuard();
    grantEmbedConsent();
    const seen: string[] = [];
    const onMessage = (event: MessageEvent) => {
      if ((event.data as { type?: string } | null)?.type === "hedera-iframe-response") {
        seen.push(event.origin);
      }
    };
    window.addEventListener("message", onMessage);
    respond("https://wallet.example", parent);
    expect(seen).toEqual(["https://wallet.example"]);
    replayEmbedParentAnswer();
    replayEmbedParentAnswer();
    window.removeEventListener("message", onMessage);
    expect(seen).toEqual([
      "https://wallet.example",
      "https://wallet.example",
      "https://wallet.example",
    ]);
    expect(pinnedEmbedParentOrigin()).toBe("https://wallet.example");
  });

  it("pins the first parent origin and rejects a later origin change", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(parent);
    installEmbedIframeGuard();
    grantEmbedConsent();
    respond("https://wallet.example", parent);
    expect(embedParentAnswered()).toBe(true);
    expect(pinnedEmbedParentOrigin()).toBe("https://wallet.example");
    respond("https://evil.example", parent);
    expect(embedParentOriginChanged()).toBe(true);
    expect(embedParentAnswered()).toBe(false);
    expect(pinnedEmbedParentOrigin()).toBe("https://wallet.example");
  });

  it("ignores a response that is not from window.parent", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(parent);
    installEmbedIframeGuard();
    grantEmbedConsent();
    respond("https://wallet.example", {});
    expect(embedParentAnswered()).toBe(false);
    expect(pinnedEmbedParentOrigin()).toBeNull();
  });

  it("posts the pairing URI to the pinned https origin after consent", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(parent);
    const original = window.postMessage;
    const spy = vi.fn();
    window.postMessage = spy as typeof window.postMessage;
    try {
      installEmbedIframeGuard();
      grantEmbedConsent();
      respond("https://wallet.example", parent);
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBe("https://wallet.example");
    } finally {
      window.postMessage = original;
    }
  });

  it("uses * for an opaque parent only after consent and a pinned answer", () => {
    const parent = { postMessage: vi.fn() };
    setFramed(parent);
    const original = window.postMessage;
    const spy = vi.fn();
    window.postMessage = spy as typeof window.postMessage;
    try {
      installEmbedIframeGuard();
      respond("null", parent);
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(spy).not.toHaveBeenCalled();
      grantEmbedConsent();
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBe("*");
    } finally {
      window.postMessage = original;
    }
  });

  it("documents * as the pairing target only for opaque or non-http origins", () => {
    expect(pairingTargetOrigin("https://wallet.example")).toBe("https://wallet.example");
    expect(pairingTargetOrigin("null")).toBe("*");
    expect(pairingTargetOrigin("app://hashpack")).toBe("*");
    expect(pairingTargetOrigin(null)).toBeNull();
  });
});
