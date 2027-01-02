import { afterEach, describe, expect, it, vi } from "vitest";
import {
  guardConnectorIframeAutoConnect,
  installHashPackLibraryGuard,
  resetHashPackLibraryGuardForTests,
} from "../src/lib/hashpack-library-guard.js";

const originalTop = Object.getOwnPropertyDescriptor(window, "top");

function setParent(origin: string | null) {
  if (origin === null) {
    if (originalTop) Object.defineProperty(window, "top", originalTop);
    return;
  }
  Object.defineProperty(window, "top", { configurable: true, get: () => ({}) });
  Object.defineProperty(window.location, "ancestorOrigins", {
    configurable: true,
    value: [origin],
  });
}

afterEach(() => {
  setParent(null);
  resetHashPackLibraryGuardForTests();
  vi.restoreAllMocks();
});

describe("HashPack library guard", () => {
  it("does not run library iframe auto-connect for a disallowed parent", async () => {
    setParent("https://evil.example");
    const checkIframeConnect = vi.fn(async () => undefined);
    const connector = { checkIframeConnect };
    guardConnectorIframeAutoConnect(connector);
    await connector.checkIframeConnect();
    expect(checkIframeConnect).not.toHaveBeenCalled();
  });

  it("leaves library iframe auto-connect in place for the allowed HashPack parent", async () => {
    setParent("https://wallet.hashpack.app");
    const checkIframeConnect = vi.fn(async () => undefined);
    const connector = { checkIframeConnect };
    guardConnectorIframeAutoConnect(connector);
    await connector.checkIframeConnect();
    expect(checkIframeConnect).toHaveBeenCalledTimes(1);
  });

  it("drops iframe discovery posts unless the parent is the allowed origin", () => {
    const original = window.postMessage;
    const spy = vi.fn();
    window.postMessage = spy as typeof window.postMessage;
    try {
      installHashPackLibraryGuard();
      setParent("https://evil.example");
      window.parent.postMessage({ type: "hedera-iframe-query" }, "*");
      expect(spy).not.toHaveBeenCalled();
      setParent("https://wallet.hashpack.app");
      window.parent.postMessage({ type: "hedera-iframe-connect", pairingString: "wc:1" }, "*");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[1]).toBe("https://wallet.hashpack.app");
    } finally {
      window.postMessage = original;
    }
  });

  it("filters iframe discovery responses by origin and parent source", () => {
    installHashPackLibraryGuard();
    const seen: string[] = [];
    window.addEventListener("message", (event) => {
      seen.push(String((event as MessageEvent).data?.type ?? ""));
    });
    const listener = (window as unknown as { __unused?: never });
    void listener;
    const bad = new MessageEvent("message", {
      data: { type: "hedera-iframe-response", metadata: { id: "x" } },
      origin: "https://evil.example",
      source: window,
    });
    window.dispatchEvent(bad);
    expect(seen).toEqual([]);
  });

  it("removes wrapped message listeners through removeEventListener", () => {
    installHashPackLibraryGuard();
    const listener = vi.fn();
    const handler = { handleEvent: vi.fn() };
    const dispatch = () =>
      window.dispatchEvent(new MessageEvent("message", { data: { type: "other" } }));

    window.addEventListener("message", listener);
    window.addEventListener("message", listener);
    window.addEventListener("message", handler, { capture: true });
    dispatch();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(handler.handleEvent).toHaveBeenCalledTimes(1);

    window.removeEventListener("message", handler, false);
    dispatch();
    expect(handler.handleEvent).toHaveBeenCalledTimes(2);

    window.removeEventListener("message", listener);
    window.removeEventListener("message", handler, true);
    listener.mockClear();
    handler.handleEvent.mockClear();
    dispatch();
    expect(listener).not.toHaveBeenCalled();
    expect(handler.handleEvent).not.toHaveBeenCalled();

    window.addEventListener("message", listener);
    dispatch();
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener("message", listener);
  });


  it("removes the abort callback from a shared signal when the message listener is removed", () => {
    installHashPackLibraryGuard();
    const controller = new AbortController();
    const signal = controller.signal;
    const add = vi.spyOn(signal, "addEventListener");
    const remove = vi.spyOn(signal, "removeEventListener");
    const listener = vi.fn();
    const other = vi.fn();

    window.addEventListener("message", other, { signal });
    for (let i = 0; i < 3; i++) {
      window.addEventListener("message", listener, { signal });
      window.removeEventListener("message", listener);
      const callback = add.mock.calls.filter(([type]) => type === "abort").at(-1)?.[1];
      expect(callback).toBeDefined();
      expect(remove).toHaveBeenLastCalledWith("abort", callback);
    }
    controller.abort();
    other.mockClear();
    window.dispatchEvent(new MessageEvent("message", { data: { type: "other" } }));
    expect(other).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

});
