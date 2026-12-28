import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

function stubMobileViewport() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe("mobile bottom dock", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    stubMobileViewport();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows the dock on chats, connect, and settings list routes", async () => {
    const chats = renderApp("/chats", composerRuntime());
    expect(await screen.findByRole("navigation", { name: "App dock" })).toBeInTheDocument();
    chats.unmount();

    const network = renderApp("/network", composerRuntime());
    expect(await screen.findByRole("navigation", { name: "App dock" })).toBeInTheDocument();
    network.unmount();

    renderApp("/settings", composerRuntime());
    expect(await screen.findByRole("navigation", { name: "App dock" })).toBeInTheDocument();
  });

  it("hides the dock on an open DM or group thread so the composer stays visible", async () => {
    const dm = renderApp("/chats/0.0.5678", composerRuntime());
    expect(await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "App dock" })).not.toBeInTheDocument();
    dm.unmount();

    const self = renderApp("/chats/0.0.1234", composerRuntime());
    expect(await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "App dock" })).not.toBeInTheDocument();
    self.unmount();

    renderApp("/groups/group-1", composerRuntime({ kind: "group" }));
    expect(await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "App dock" })).not.toBeInTheDocument();
  });

  it("lets an open mobile thread fill the viewport and pads the composer for the home indicator", () => {
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{[\s\S]*\.split-shell\.thread-open \{[^}]*padding-bottom:\s*0/,
    );
    expect(css).toMatch(
      /@media \(max-width: 767px\) \{[\s\S]*\.split-shell\.thread-open \.chat-stage[\s\S]*height:\s*100%/,
    );
    expect(css).toMatch(
      /\.pane \.composer \{[^}]*padding-bottom:\s*max\([^)]*env\(safe-area-inset-bottom\)/,
    );
  });
});
