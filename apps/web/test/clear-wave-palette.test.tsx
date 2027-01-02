import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);
const tokens = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/tokens.css"),
  "utf8",
);

function channel(hex: string, shift: number): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const channelValue = (value >> shift) & 255;
  const scaled = channelValue / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function contrast(foreground: string, background: string): number {
  const left =
    0.2126 * channel(foreground, 16) +
    0.7152 * channel(foreground, 8) +
    0.0722 * channel(foreground, 0);
  const right =
    0.2126 * channel(background, 16) +
    0.7152 * channel(background, 8) +
    0.0722 * channel(background, 0);
  const [hi, lo] = left > right ? [left, right] : [right, left];
  return (hi + 0.05) / (lo + 0.05);
}

describe("Gram landing palette", () => {
  it("locks light and dark tokens to the Gram landing page plum, cream, gold, coral, and violet stops", () => {
    expect(tokens).toMatch(/--backdrop:\s*light-dark\(#fff4cc,\s*#190820\)/i);
    expect(tokens).toMatch(/--canvas:\s*light-dark\(#fff4cc,\s*#190820\)/i);
    expect(tokens).toMatch(/--panel:\s*light-dark\(#ffffff,\s*#2b1238\)/i);
    expect(tokens).toMatch(/--elevated:\s*light-dark\(#ffffff,\s*#3c1d4d\)/i);
    expect(tokens).toMatch(/--ink:\s*light-dark\(#2b1238,\s*#fff3e6\)/i);
    expect(tokens).toMatch(/--muted:\s*light-dark\(#5f436e,\s*#d6c2de\)/i);
    expect(tokens).toMatch(/--cta:\s*light-dark\(#2b1238,\s*#ffd02e\)/i);
    expect(tokens).toMatch(/--btnt:\s*light-dark\(#fff3e6,\s*#2b1238\)/i);
    expect(tokens).toMatch(/--coral:\s*#ff6a5c/i);
    expect(tokens).toMatch(/--violet:\s*#7b4bd1/i);
    expect(tokens).toMatch(/--gold:\s*#ffd02e/i);
    expect(tokens).toMatch(/--verified-gold:\s*#ffd02e/i);
    expect(tokens).toMatch(/--verified-gold-tick:\s*#2b1238/i);
    expect(tokens).toMatch(/--verified-gold-ring:\s*light-dark\(#b8860b,/i);
    expect(css).toMatch(/Gabarito/);
    expect(css).toMatch(/Figtree/);
    expect(css).not.toMatch(/neon|glow/i);
  });

  it("keeps WCAG AA contrast for ink, muted copy, CTAs, and unread badges in light and dark modes", () => {
    expect(contrast("#2b1238", "#fff4cc")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#2b1238", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#5f436e", "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#5f436e", "#fff4cc")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#fff3e6", "#2b1238")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#fff3e6", "#190820")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#d6c2de", "#2b1238")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#d6c2de", "#3c1d4d")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#2b1238", "#ffd02e")).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/\.unread-badge \{[^}]*background:\s*var\(--cta\)/);
    expect(css).toMatch(/\.unread-badge \{[^}]*color:\s*var\(--btnt\)/);
    expect(css).toMatch(/\.btn \{[^}]*background:\s*var\(--btn\)/);
    expect(tokens).toMatch(/--cream-logo:\s*#fff1b0/i);
    expect(tokens).toMatch(/--btn:\s*light-dark\(#2b1238,\s*var\(--cream-logo\)\)/i);
    expect(contrast("#2b1238", "#fff1b0")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#2b1238", "#f0e2a0")).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/\.bubble\.me \{[^}]*background:\s*var\(--cta\)/);
  });

  it("gives the active mobile header tab a Gram pill with AA text", () => {
    expect(css).toMatch(
      /\.mobile-header-tab\[aria-current="page"\],\s*\.mobile-header-tab\.active \{[^}]*background:[^}]*var\(--dock-active\)/,
    );
    expect(css).toMatch(
      /\.mobile-header-tab\[aria-current="page"\],\s*\.mobile-header-tab\.active \{[^}]*font-weight:\s*800/,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\] \.mobile-header-tab\[aria-current="page"\],\s*:root\[data-theme="dark"\] \.mobile-header-tab\.active \{[^}]*color:\s*var\(--ink\)/,
    );
    expect(contrast("#2b1238", "#fff1b0")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#fff3e6", "#3c1d4d")).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the dark-mode active chat row title and 0.0.x subtitle at WCAG AA", () => {
    expect(css).toMatch(
      /:root\[data-theme="dark"\] \.thread-row\[aria-current="page"\] \{[^}]*background:\s*#3[Cc]1[Dd]4[Dd]/,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\] \.thread-row\[aria-current="page"\] \{[^}]*border-left:[^}]*#[Ff][Ff][Dd]02[Ee]/,
    );
    expect(contrast("#fff3e6", "#3c1d4d")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#d6c2de", "#3c1d4d")).toBeGreaterThanOrEqual(4.5);
  });
});
