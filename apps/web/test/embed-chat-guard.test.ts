import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ancestorChainAllows,
  createHostGuard,
  fetchEmbedOrigins,
  openEmbedPopup,
  parseEmbedChatQuery,
} from "../src/embed-chat/host-guard.js";

const APP = "dapp_0123456789abcdef0123456789abcdef";
const HOST = "https://hashpop.example";
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
const originalOpener = Object.getOwnPropertyDescriptor(window, "opener");
const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function setParent(parent: { postMessage: ReturnType<typeof vi.fn> }) {
  Object.defineProperty(window, "parent", { configurable: true, value: parent });
}

function setAncestors(entries: string[] | undefined) {
  Object.defineProperty(window.location, "ancestorOrigins", {
    configurable: true,
    value: entries,
  });
}

function hostMessage(parent: object, origin: string, data: unknown) {
  const event = new MessageEvent("message", { data, origin });
  Object.defineProperty(event, "source", { value: parent });
  return event;
}

afterEach(() => {
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  if (originalOpener) Object.defineProperty(window, "opener", originalOpener);
  setAncestors(undefined);
  vi.restoreAllMocks();
});

describe("embed chat host guard", () => {
  it("accepts only a registry dappId and v=1 in the query", () => {
    expect(parseEmbedChatQuery(`?app=${APP}&v=1`)).toBe(APP);
    expect(parseEmbedChatQuery(`?app=${APP}&v=1&peer=0.0.1`)).toBeNull();
    expect(parseEmbedChatQuery("?app=hashpop&v=1")).toBeNull();
  });

  it("checks origin before parsing a parent message", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined });
    expect(guard.pinHost()).toBe(true);
    let parsed = false;
    const data = {
      gram: "embed",
      v: 1,
      type: "close",
      get extra() {
        parsed = true;
        return true;
      },
    };
    expect(guard.handle(hostMessage(parent, "https://evil.example", data))).toBeNull();
    expect(parsed).toBe(false);
    expect(guard.inert).toBe(true);
  });

  it("pins the first allowed host origin and goes inert on mismatch", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);
    const guard = createHostGuard({
      win: window,
      origins: [HOST],
      log: () => undefined,
    });
    expect(guard.pinHost()).toBe(true);
    expect(guard.handle(hostMessage(parent, HOST, { gram: "embed", v: 1, type: "setTheme", theme: "dark" }))?.type).toBe(
      "setTheme",
    );
    expect(guard.hostOrigin).toBe(HOST);
    guard.post({ gram: "embed", v: 1, type: "ready" });
    expect(parent.postMessage).toHaveBeenCalledWith({ gram: "embed", v: 1, type: "ready" }, HOST);

    expect(guard.handle(hostMessage(parent, "https://evil.example", { gram: "embed", v: 1, type: "close" }))).toBeNull();
    expect(guard.inert).toBe(true);
    guard.post({ gram: "embed", v: 1, type: "error", code: "ORIGIN_NOT_ALLOWED" });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });

  it("drops messages from another window without going inert", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined });
    expect(
      guard.handle(hostMessage({}, HOST, { gram: "embed", v: 1, type: "setTheme", theme: "dark" })),
    ).toBeNull();
    expect(guard.inert).toBe(false);
    expect(guard.pinHost()).toBe(true);
    expect(
      guard.handle(hostMessage({}, HOST, { gram: "embed", v: 1, type: "setTheme", theme: "dark" })),
    ).toBeNull();
    expect(guard.inert).toBe(false);
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("goes inert when an ancestor is opaque or not the pinned host", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST, "null"]);
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined });
    expect(guard.pinHost()).toBe(false);
    expect(guard.inert).toBe(true);

    setAncestors([HOST, "https://wallet.example"]);
    expect(ancestorChainAllows(window, HOST)).toBe(false);
  });

  it("posts a recoverable error after pinning when the host sends a bad message", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined });
    expect(guard.pinHost()).toBe(true);
    guard.handle(hostMessage(parent, HOST, { gram: "embed", v: 1, type: "close" }));
    guard.handle(hostMessage(parent, HOST, { gram: "embed", v: 1, type: "nope" }));
    guard.handle(hostMessage(parent, HOST, { gram: "embed", v: 2, type: "close" }));
    expect(guard.inert).toBe(false);
    expect(parent.postMessage).toHaveBeenCalledWith(
      { gram: "embed", v: 1, type: "error", code: "BAD_MESSAGE" },
      HOST,
    );
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  it("goes inert with no further posts when a registry refresh drops the host origin", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);
    const onInert = vi.fn();
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined, onInert });
    expect(guard.pinHost()).toBe(true);
    guard.handle(hostMessage(parent, HOST, { gram: "embed", v: 1, type: "close" }));
    guard.post({ gram: "embed", v: 1, type: "ready" });
    guard.refreshOrigins(["https://other.example"]);
    expect(onInert).toHaveBeenCalledTimes(1);
    expect(guard.inert).toBe(true);
    guard.post({ gram: "embed", v: 1, type: "resize", h: 200 });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });

  it("does not post state before consent", () => {
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);
    const guard = createHostGuard({
      win: window,
      origins: [HOST],
      log: () => undefined,
    });
    expect(guard.pinHost()).toBe(true);
    guard.handle(hostMessage(parent, HOST, { gram: "embed", v: 1, type: "close" }));
    guard.post({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 1 });
    expect(parent.postMessage).not.toHaveBeenCalled();
    guard.setConsented(true);
    guard.post({ gram: "embed", v: 1, type: "state", signedIn: true, unread: 1 });
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });

  it("opens popups with noopener,noreferrer and ignores opener messages", () => {
    const open = vi.fn(() => null);
    openEmbedPopup("https://app.usegram.app/embed", { open } as unknown as Window);
    expect(open).toHaveBeenCalledWith("https://app.usegram.app/embed", "_blank", "noopener,noreferrer");

    const parent = { postMessage: vi.fn() };
    const opener = { postMessage: vi.fn() };
    setParent(parent);
    Object.defineProperty(window, "opener", { configurable: true, value: opener });
    setAncestors([HOST]);
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined });
    expect(guard.pinHost()).toBe(true);
    expect(
      guard.handle(hostMessage(opener, HOST, { gram: "embed", v: 1, type: "close" })),
    ).toBeNull();
    expect(guard.inert).toBe(false);
  });

  it("rejects a top-level window and an empty Firefox referrer", () => {
    const parent = { postMessage: vi.fn() };
    setAncestors(undefined);
    Object.defineProperty(document, "referrer", { configurable: true, value: "" });
    expect(ancestorChainAllows(window, HOST)).toBe(false);

    setParent(parent);
    setAncestors([HOST]);
    Object.defineProperty(window, "parent", { configurable: true, value: window });
    expect(ancestorChainAllows(window, HOST)).toBe(false);
    const guard = createHostGuard({ win: window, origins: [HOST], log: () => undefined });
    expect(guard.pinHost()).toBe(false);
    expect(guard.inert).toBe(true);
  });

  it("rejects registry bodies with http origins, IP literals, or extra keys", async () => {
    const approved = {
      dappId: APP,
      status: "approved",
      origins: [HOST],
      updatedAt: "2027-01-02T00:00:00Z",
    };
    await expect(
      fetchEmbedOrigins("https://api.example", APP, async () => Response.json(approved)),
    ).resolves.toEqual([HOST]);
    await expect(
      fetchEmbedOrigins("https://api.example", APP, async () =>
        Response.json({ ...approved, origins: ["http://hashpop.example"] }),
      ),
    ).resolves.toBeNull();
    await expect(
      fetchEmbedOrigins("https://api.example", APP, async () =>
        Response.json({ ...approved, origins: ["https://127.0.0.1"] }),
      ),
    ).resolves.toBeNull();
    await expect(
      fetchEmbedOrigins("https://api.example", APP, async () => Response.json({ ...approved, extra: true })),
    ).resolves.toBeNull();
  });
});

describe("host messages never call the wallet", () => {
  it("keeps the embed chat plumbing free of wallet and consent prompts", () => {
    const main = readFileSync(join(webRoot, "src/embed-chat/main.ts"), "utf8");
    const guard = readFileSync(join(webRoot, "src/embed-chat/host-guard.ts"), "utf8");
    for (const source of [main, guard]) {
      expect(source).not.toMatch(/wallet-connect|createWalletGesture|pairEmbedWallet|signAppSession/);
    }
  });
});

describe("HashPack nested frame CH-7", () => {
  it("confirms hedera-wallet-connect 2.1.3 posts the iframe handshake only to window.parent", () => {
    const require = createRequire(import.meta.url);
    const controller = readFileSync(
      join(dirname(require.resolve("@hashgraph/hedera-wallet-connect/package.json")), "dist/lib/shared/extensionController.js"),
      "utf8",
    );
    expect(controller).toContain("window.parent.postMessage({ type: EVENTS.iframeQuery }");
    expect(controller).toContain("window.parent.postMessage({ type: EVENTS.iframeConnect, pairingString }");
    expect(controller).not.toContain("window.top.postMessage");
    const finding = readFileSync(join(webRoot, "../../docs/embed-ch7-hashpack.md"), "utf8");
    expect(finding).toContain("window.parent");
    expect(finding).toContain("noopener,noreferrer");
  });
});
