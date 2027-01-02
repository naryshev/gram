import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, resetEmbedMountForTests } from "../../../packages/embed/src/dev.js";
import { startEmbedChat } from "../src/embed-chat/main.js";

const APP = "dapp_0123456789abcdef0123456789abcdef";
const HOST = "https://hashpop.example";
const originalParent = Object.getOwnPropertyDescriptor(window, "parent");

function setParent(parent: { postMessage: ReturnType<typeof vi.fn> }) {
  Object.defineProperty(window, "parent", { configurable: true, value: parent });
}

function setAncestors(entries: string[]) {
  Object.defineProperty(window.location, "ancestorOrigins", {
    configurable: true,
    value: entries,
  });
}

afterEach(() => {
  resetEmbedMountForTests();
  if (originalParent) Object.defineProperty(window, "parent", originalParent);
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.ready;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("embed chat boot handshake", () => {
  it("posts ready after a delayed registry fetch and applies a theme queued before ready", async () => {
    history.replaceState(null, "", `/embed/chat?app=${APP}&v=1`);
    const gramOrigin = window.location.origin;
    let release: (value: Response) => void = () => undefined;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );

    const postedToWidget: unknown[] = [];
    const parent = {
      postMessage: vi.fn((data: unknown) => {
        const frame = document.querySelector("iframe");
        const event = new MessageEvent("message", { data, origin: gramOrigin });
        Object.defineProperty(event, "source", { value: frame?.contentWindow });
        window.dispatchEvent(event);
      }),
    };
    setParent(parent);
    setAncestors([HOST]);

    const boot = startEmbedChat({
      apiBase: "https://api.example",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      refreshMs: 0,
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const embed = mount(host, { app: APP, gramOrigin, theme: "dark" });
    const frame = host.querySelector("iframe");
    if (!frame) throw new Error("missing iframe");
    Object.defineProperty(frame, "contentWindow", {
      configurable: true,
      value: {
        postMessage(data: unknown) {
          postedToWidget.push(data);
          const event = new MessageEvent("message", { data, origin: HOST });
          Object.defineProperty(event, "source", { value: parent });
          window.dispatchEvent(event);
        },
      },
    });
    frame.dispatchEvent(new Event("load"));
    embed.setTheme("light");
    expect(postedToWidget).toEqual([]);
    expect(parent.postMessage).not.toHaveBeenCalled();

    release(
      Response.json({
        dappId: APP,
        status: "approved",
        origins: [HOST],
        updatedAt: "2027-01-02T00:00:00Z",
      }),
    );
    await boot;
    await vi.waitFor(() => {
      expect(parent.postMessage).toHaveBeenCalledWith({ gram: "embed", v: 1, type: "ready" }, HOST);
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    embed.destroy();
  });

  it("does not brick the widget when a non-parent message arrives before pin", async () => {
    history.replaceState(null, "", `/embed/chat?app=${APP}&v=1`);
    let release: (value: Response) => void = () => undefined;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const parent = { postMessage: vi.fn() };
    setParent(parent);
    setAncestors([HOST]);

    const boot = startEmbedChat({
      apiBase: "https://api.example",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      refreshMs: 0,
    });

    const stray = new MessageEvent("message", {
      data: { gram: "embed", v: 1, type: "setTheme", theme: "dark" },
      origin: HOST,
    });
    Object.defineProperty(stray, "source", { value: {} });
    window.dispatchEvent(stray);

    release(
      Response.json({
        dappId: APP,
        status: "approved",
        origins: [HOST],
        updatedAt: "2027-01-02T00:00:00Z",
      }),
    );
    const guard = await boot;
    expect(guard?.inert).toBe(false);
    expect(parent.postMessage).toHaveBeenCalledWith({ gram: "embed", v: 1, type: "ready" }, HOST);
  });
});
