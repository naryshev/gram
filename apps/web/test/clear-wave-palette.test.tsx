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

describe("Clear Wave palette", () => {
  it("locks light and dark tokens to the Clear Wave stops", () => {
    expect(tokens).toMatch(/--ice:\s*#F5F9FE/i);
    expect(tokens).toMatch(/--periwinkle:\s*#BFD5FE/i);
    expect(tokens).toMatch(/--cornflower:\s*#9EB6FE/i);
    expect(tokens).toMatch(/--indigo:\s*#839AFE/i);
    expect(tokens).toMatch(/--wave:\s*#736BF1/i);
    expect(tokens).toMatch(/--cta:\s*#5B52E0/i);
    expect(tokens).toMatch(/--backdrop:\s*light-dark\(#F5F9FE,\s*#0B0F1E\)/i);
    expect(tokens).toMatch(/--canvas:\s*light-dark\(#F5F9FE,\s*#0B0F1E\)/i);
    expect(tokens).toMatch(/--panel:\s*light-dark\(#FFFFFF,\s*#131A33\)/i);
    expect(tokens).toMatch(/--elevated:\s*light-dark\(#FFFFFF,\s*#1B2444\)/i);
    expect(tokens).toMatch(/--ink:\s*light-dark\(#14192E,\s*#F5F9FE\)/i);
    expect(tokens).toMatch(/--muted:\s*light-dark\(#525C7A,\s*#A9B7D8\)/i);
    expect(tokens).toMatch(/--gold:\s*#ffd02e/);
    expect(tokens).toMatch(/--verified-gold:\s*#ffd02e/);
    expect(tokens).toMatch(/--verified-gold-tick:\s*#2b1238/);
    expect(tokens).toMatch(/--verified-gold-ring:\s*light-dark\(#b8860b,/);
    expect(css).toMatch(/Gabarito/);
    expect(css).toMatch(/Figtree/);
    expect(css).not.toMatch(/neon|glow/i);
  });

  it("keeps WCAG AA contrast for ink, muted copy, CTAs, and unread badges", () => {
    expect(contrast("#14192E", "#F5F9FE")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#14192E", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#525C7A", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#525C7A", "#F5F9FE")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#FFFFFF", "#5B52E0")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#FFFFFF", "#736BF1")).toBeLessThan(4.5);
    expect(contrast("#F5F9FE", "#0B0F1E")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#A9B7D8", "#131A33")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#A9B7D8", "#1B2444")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#2b1238", "#ffd02e")).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/\.unread-badge \{[^}]*background:\s*var\(--cta\)/);
    expect(css).toMatch(/\.unread-badge \{[^}]*color:\s*#fff(?:fff)?/i);
    expect(css).toMatch(/\.btn \{[^}]*background:\s*var\(--cta\)/);
    expect(css).toMatch(/\.bubble\.me \{[^}]*background:\s*var\(--cta\)/);
  });

  it("gives the active mobile dock tab a Clear Wave pill with AA text", () => {
    expect(css).toMatch(
      /\.mobile-dock a\[aria-current="page"\],\s*\.mobile-dock a\.active \{[^}]*background:[^}]*var\(--periwinkle\)/,
    );
    expect(css).toMatch(
      /\.mobile-dock a\[aria-current="page"\],\s*\.mobile-dock a\.active \{[^}]*font-weight:\s*800/,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\] \.mobile-dock a\[aria-current="page"\],\s*:root\[data-theme="dark"\] \.mobile-dock a\.active \{[^}]*color:\s*var\(--ink\)/,
    );
    expect(contrast("#14192E", "#BFD5FE")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#F5F9FE", "#1B2444")).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the dark-mode active chat row title and 0.0.x subtitle at WCAG AA", () => {
    expect(css).toMatch(
      /:root\[data-theme="dark"\] \.thread-row\[aria-current="page"\] \{[^}]*background:\s*#1[Bb]2444/,
    );
    expect(css).toMatch(
      /:root\[data-theme="dark"\] \.thread-row\[aria-current="page"\] \{[^}]*border-left:[^}]*#736[Bb][Ff]1/,
    );
    expect(contrast("#F5F9FE", "#1B2444")).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#A9B7D8", "#1B2444")).toBeGreaterThanOrEqual(4.5);
  });
});

