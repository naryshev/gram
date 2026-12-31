import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

afterEach(() => {
  cleanup();
  useSession.getState().reset();
  vi.unstubAllGlobals();
});

describe("mobile Chats list card", () => {
  it("wraps the chat list rows in a card below the Chats header", async () => {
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    useSession.getState().openThread("0.0.1234");

    renderApp("/chats", composerRuntime());
    const list = await screen.findByRole("navigation", { name: "Conversations" });
    expect(list).toHaveClass("conversation-list", "chats-card");
    expect(list.closest(".mobile-chats-pane")).not.toBeNull();
    expect(list.querySelector(".thread-row")).not.toBeNull();
    const title = screen.getByRole("heading", { level: 1, name: "Chats" });
    expect(title.closest(".chats-card")).toBeNull();
  });
});
