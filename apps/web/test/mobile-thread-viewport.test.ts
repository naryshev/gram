import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const appCss = readFileSync(join(rootDir, "src/styles/app.css"), "utf8");
const appShell = readFileSync(join(rootDir, "src/components/AppShell.tsx"), "utf8");

function mobileThreadLockBlock(): string {
  const marker = appCss.indexOf("Mobile active-thread viewport lock");
  expect(marker).toBeGreaterThan(-1);
  return appCss.slice(appCss.indexOf("@media (max-width: 767px)", marker));
}

function rule(css: string, selector: string): string {
  const index = css.indexOf(selector + " {");
  if (index < 0) throw new Error("missing rule for " + selector);
  const open = css.indexOf("{", index);
  const close = css.indexOf("}", open);
  return css.slice(open + 1, close);
}

describe("Mobile active-thread composer stays inside the visible viewport", () => {
  const css = mobileThreadLockBlock();

  it("neutralizes the base .app-frame min-height: 100vh on mobile", () => {
    expect(appCss).toMatch(/\.app-frame\s*\{[^}]*min-height:\s*100vh;/);
    const frame = rule(css, ".app-frame");
    expect(frame).toMatch(/min-height:\s*0;/);
    expect(frame).toMatch(/max-height:\s*100dvh;/);
  });

  it("pins the open thread shell to the dynamic viewport", () => {
    const shell = rule(css, ".split-shell.thread-open");
    expect(shell).toMatch(/position:\s*fixed;/);
    expect(shell).toMatch(/inset:\s*0;/);
    expect(shell).toMatch(/height:\s*100dvh;/);
    expect(shell).toMatch(/max-height:\s*100dvh;/);
    expect(shell).toMatch(/overflow:\s*hidden;/);
    expect(shell).toMatch(/grid-template-rows:\s*minmax\(0,\s*1fr\);/);
    expect(shell).not.toMatch(/100vh/);
  });

  it("keeps the center stage, chat stage, and pane as shrinkable flex columns", () => {
    const chain = rule(
      css,
      ".split-shell.thread-open .center-stage,\n  .split-shell.thread-open .chat-stage,\n  .split-shell.thread-open .pane",
    );
    expect(chain).toMatch(/display:\s*flex;/);
    expect(chain).toMatch(/flex-direction:\s*column;/);
    expect(chain).toMatch(/flex:\s*1 1 0;/);
    expect(chain).toMatch(/min-height:\s*0;/);
    expect(chain).toMatch(/overflow:\s*hidden;/);
  });

  it("lets only the message log scroll", () => {
    const log = rule(css, ".split-shell.thread-open .log");
    expect(log).toMatch(/flex:\s*1 1 0;/);
    expect(log).toMatch(/min-height:\s*0;/);
    expect(log).toMatch(/overflow-y:\s*auto;/);
    expect(log).toMatch(/overscroll-behavior-y:\s*contain;/);
  });

  it("pins the composer above the bottom safe area", () => {
    const composer = rule(css, ".split-shell.thread-open .pane .composer");
    expect(composer).toMatch(/flex-shrink:\s*0;/);
    expect(composer).toMatch(/flex:\s*0 0 auto;/);
    // The later mobile composer-lift rule raises this above the home indicator.
    const lifted = appCss.slice(appCss.indexOf("Mobile zoom guards"));
    expect(lifted).toMatch(
      /\.split-shell\.thread-open \.pane \.composer\s*\{[^}]*padding-bottom:\s*max\(\s*22px,\s*calc\(12px \+ env\(safe-area-inset-bottom,\s*0px\)\)\s*\);/,
    );
  });

  it("scopes the lock to open chat/group threads so other mobile detail pages scroll", () => {
    expect(css).not.toMatch(/\.split-shell\.mobile-detail\s*\{[^}]*position:\s*fixed/);
    expect(appShell).toContain('threadOpen ? " thread-open" : ""');
    const start = appShell.indexOf("function isOpenMobileThread");
    const body = appShell.slice(start, appShell.indexOf("}", start));
    expect(body).toContain("chats");
    expect(body).toContain("groups");
  });
});
