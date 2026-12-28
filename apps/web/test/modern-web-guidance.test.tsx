import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { applyTheme } from "../src/lib/theme.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const indexHtml = readFileSync(join(rootDir, "index.html"), "utf8");
const themeBoot = readFileSync(join(rootDir, "public/theme-boot.js"), "utf8");
const appCss = readFileSync(join(rootDir, "src/styles/app.css"), "utf8");
const tokensCss = readFileSync(join(rootDir, "src/styles/tokens.css"), "utf8");

describe("Modern Web Guidance 1.0 refresh", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
  });

  it("declares color-scheme metadata and syncs it on theme changes", () => {
    expect(indexHtml).toMatch(/<meta\s+name="color-scheme"\s+content="light dark"\s*\/>/);
    expect(themeBoot).toMatch(/meta\[name="color-scheme"\]/);

    const meta = document.createElement("meta");
    meta.name = "color-scheme";
    meta.content = "light dark";
    document.head.appendChild(meta);

    try {
      applyTheme("dark");
      expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
      expect(meta.content).toBe("dark");

      applyTheme("light");
      expect(document.documentElement.getAttribute("data-theme")).toBe("light");
      expect(meta.content).toBe("light");

      applyTheme("system");
      expect(document.documentElement.getAttribute("data-theme")).toBeNull();
      expect(meta.content).toBe("light dark");
    } finally {
      meta.remove();
    }
  });

  it("exposes a skip link and main landmark in AppShell", async () => {
    renderApp("/chats/0.0.5678", composerRuntime({ kind: "dm" }));
    const skip = await screen.findByRole("link", { name: /skip to main content/i });
    expect(skip).toHaveAttribute("href", "#main-stage");
    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("id", "main-stage");
  });

  it("uses a native <dialog> element with closedby=any for ProfileCard", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime({ kind: "dm" }));
    await user.click(await screen.findByRole("button", { name: /open profile/i }));
    const dialog = await screen.findByRole("dialog", { name: /profile/i });
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("closedby", "any");
    expect(dialog).toHaveAttribute("open");
  });

  it("uses MWG 1.0 animations, scrollbars, and reduced-motion safeguards", () => {
    expect(tokensCss).toMatch(/--ease-spring:\s*linear\(/);
    expect(tokensCss).toMatch(/@supports not \(animation-timing-function:\s*linear\(0, 1\)\)/);
    expect(tokensCss).toMatch(/accent-color:\s*var\(--cta\)/);
    expect(appCss).toMatch(/@starting-style/);
    expect(appCss).toMatch(/transition-behavior:\s*allow-discrete/);
    expect(appCss).toMatch(/scrollbar-color:/);
    expect(appCss).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)/);
    expect(appCss).not.toMatch(/neon|glow/i);
  });
});
