import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GramEmbedError, isAllowedGramOrigin, mount, resetEmbedMountForTests } from "../src/dev.js";

const dist = join(dirname(fileURLToPath(import.meta.url)), "../dist");

const APP = "dapp_0123456789abcdef0123456789abcdef";
const ORIGIN = "http://127.0.0.1:5199";

function hostEl(): HTMLElement {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return el;
}

function iframeOf(el: HTMLElement): HTMLIFrameElement {
  const frame = el.querySelector("iframe");
  if (!frame) throw new Error("missing iframe");
  return frame;
}

function dispatch(data: unknown, origin: string, source: unknown) {
  const event = new MessageEvent("message", { data, origin });
  Object.defineProperty(event, "source", { value: source });
  window.dispatchEvent(event);
}

afterEach(() => {
  resetEmbedMountForTests();
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("@gram/embed loader", () => {
  it("creates a sandboxed iframe with only app and v in the URL", () => {
    const el = hostEl();
    const embed = mount(el, { app: APP, gramOrigin: ORIGIN, theme: "dark" });
    const frame = iframeOf(el);
    expect(frame.src).toBe(`${ORIGIN}/embed/chat?app=${APP}&v=1`);
    expect(frame.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms",
    );
    expect(frame.getAttribute("allow")).toBe("clipboard-write");
    expect(frame.getAttribute("referrerpolicy")).toBe("strict-origin");
    embed.destroy();
  });

  it("throws ALREADY_MOUNTED for a second widget", () => {
    const embed = mount(hostEl(), { app: APP, gramOrigin: ORIGIN });
    expect(() => mount(hostEl(), { app: APP, gramOrigin: ORIGIN })).toThrow(GramEmbedError);
    try {
      mount(hostEl(), { app: APP, gramOrigin: ORIGIN });
    } catch (error) {
      expect((error as GramEmbedError).code).toBe("ALREADY_MOUNTED");
    }
    embed.destroy();
  });

  it("accepts a widget event only from the iframe origin and source", () => {
    const el = hostEl();
    const embed = mount(el, { app: APP, gramOrigin: ORIGIN });
    const frame = iframeOf(el);
    const seen: string[] = [];
    embed.on("ready", () => seen.push("ready"));
    dispatch({ gram: "embed", v: 1, type: "ready" }, "https://evil.test", frame.contentWindow);
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, window);
    dispatch({ gram: "embed", v: 1, type: "ready", extra: true }, ORIGIN, frame.contentWindow);
    expect(seen).toEqual([]);
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, frame.contentWindow);
    expect(seen).toEqual(["ready"]);
    embed.destroy();
  });

  it("posts to the widget origin and queues until ready", () => {
    const el = hostEl();
    const embed = mount(el, { app: APP, gramOrigin: ORIGIN, theme: "light" });
    const frame = iframeOf(el);
    const posted: Array<{ data: unknown; origin: string }> = [];
    Object.defineProperty(frame, "contentWindow", {
      configurable: true,
      value: {
        postMessage(data: unknown, targetOrigin: string) {
          posted.push({ data, origin: targetOrigin });
        },
      },
    });
    frame.dispatchEvent(new Event("load"));
    embed.open({ peer: "0.0.42" });
    embed.setTheme("dark");
    embed.close();
    expect(posted).toEqual([]);
    dispatch({ gram: "embed", v: 1, type: "ready" }, "https://evil.test", frame.contentWindow);
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, window);
    expect(posted).toEqual([]);
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, frame.contentWindow);
    expect(posted.every((item) => item.origin === ORIGIN)).toBe(true);
    expect(posted.map((item) => (item.data as { type: string }).type)).toEqual([
      "open",
      "setTheme",
      "close",
    ]);
    expect((posted[1]?.data as { theme: string }).theme).toBe("dark");
    embed.destroy();
  });

  it("keeps at most 8 queued commands and last-one-wins per type", () => {
    const el = hostEl();
    const embed = mount(el, { app: APP, gramOrigin: ORIGIN });
    const frame = iframeOf(el);
    const posted: unknown[] = [];
    Object.defineProperty(frame, "contentWindow", {
      configurable: true,
      value: {
        postMessage(data: unknown) {
          posted.push(data);
        },
      },
    });
    embed.open({ peer: "0.0.1" });
    embed.open({ peer: "0.0.2" });
    embed.setTheme("dark");
    embed.setTheme("light");
    embed.close();
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, frame.contentWindow);
    const types = posted.map((item) => item as { type: string; peer?: string; theme?: string });
    expect(types.filter((item) => item.type === "open")).toEqual([
      { gram: "embed", v: 1, type: "open", peer: "0.0.2" },
    ]);
    expect(types.filter((item) => item.type === "setTheme").at(-1)?.theme).toBe("light");
    embed.destroy();
  });

  it("rate-limits open to 10 per minute", () => {
    const el = hostEl();
    const embed = mount(el, { app: APP, gramOrigin: ORIGIN });
    const frame = iframeOf(el);
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, frame.contentWindow);
    const codes: string[] = [];
    embed.on("error", (event) => codes.push(event.code));
    for (let i = 0; i < 11; i++) embed.open({ peer: "0.0.7" });
    expect(codes).toEqual(["RATE_LIMITED"]);
    embed.destroy();
  });

  it("sends nothing on iframe load and flushes the queued theme after ready", () => {
    const el = hostEl();
    const embed = mount(el, { app: APP, gramOrigin: ORIGIN, theme: "dark" });
    const frame = iframeOf(el);
    const posted: unknown[] = [];
    Object.defineProperty(frame, "contentWindow", {
      configurable: true,
      value: {
        postMessage(data: unknown) {
          posted.push(data);
        },
      },
    });
    frame.dispatchEvent(new Event("load"));
    embed.setTheme("light");
    expect(posted).toEqual([]);
    dispatch({ gram: "embed", v: 1, type: "ready" }, ORIGIN, frame.contentWindow);
    expect(posted).toEqual([{ gram: "embed", v: 1, type: "setTheme", theme: "light" }]);
    embed.destroy();
  });

  it("lets the production entry ignore gramOrigin and GRAM_EMBED_ORIGIN", async () => {
    const { mount: productionMount } = await import("../src/index.js");
    (globalThis as typeof globalThis & { GRAM_EMBED_ORIGIN?: string }).GRAM_EMBED_ORIGIN = ORIGIN;
    const el = hostEl();
    const embed = productionMount(el, { app: APP, gramOrigin: ORIGIN } as { app: string });
    expect(iframeOf(el).src).toBe(`https://app.usegram.app/embed/chat?app=${APP}&v=1`);
    embed.destroy();
    delete (globalThis as typeof globalThis & { GRAM_EMBED_ORIGIN?: string }).GRAM_EMBED_ORIGIN;
  });

  it("accepts only the production, preview, and local Gram origins", () => {
    expect(isAllowedGramOrigin("https://app.usegram.app")).toBe(true);
    expect(isAllowedGramOrigin("https://gram-preview.vercel.app")).toBe(true);
    expect(isAllowedGramOrigin("http://127.0.0.1:5199")).toBe(true);
    expect(isAllowedGramOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedGramOrigin("https://evil.test")).toBe(false);
    expect(isAllowedGramOrigin("https://app.usegram.app.evil.test")).toBe(false);
    expect(isAllowedGramOrigin("http://localhost")).toBe(false);
    expect(isAllowedGramOrigin("https://localhost:5173")).toBe(false);
    expect(isAllowedGramOrigin("http://127.0.0.1")).toBe(false);
    expect(isAllowedGramOrigin("https://gram-preview.vercel.app.evil.test")).toBe(false);
    expect(isAllowedGramOrigin("https://vercel.app")).toBe(false);
    expect(isAllowedGramOrigin("")).toBe(false);
  });

  it("strips dev override strings from the production bundles", () => {
    for (const file of ["index.js", "embed.iife.js"]) {
      const source = readFileSync(join(dist, file), "utf8");
      expect(source, file).not.toContain("GRAM_EMBED_ORIGIN");
      expect(source, file).not.toContain("gramOrigin");
      expect(source, file).not.toContain("localhost");
      expect(source, file).not.toContain("127.0.0.1");
      expect(source, file).not.toContain("vercel.app");
    }
  });
});
