import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

describe("Servers browser", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("loads /v1/explore/servers and searches with q", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime({ kind: "channel" });
    runtime.apiUrl = "https://gram.test";
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "https://gram.test");
        if (url.pathname === "/v1/explore/servers") {
          seen.push(url.searchParams.get("q") ?? "");
          return Response.json({
            items: [
              {
                id: "public-1",
                name: "Public Hangout",
                description: "Open lobby",
                memberCount: 12,
                channelCount: 4,
                createdAt: "2026-12-01T00:00:00Z",
              },
            ],
            nextCursor: null,
          });
        }
        return new Response("null", { status: 404 });
      }),
    );
    renderApp("/servers", runtime);
    expect(await screen.findByRole("heading", { name: /server browser/i })).toBeInTheDocument();
    expect(await screen.findByText("Public Hangout")).toBeInTheDocument();
    expect(screen.getByText("Open lobby")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Hangout" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create server/i })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Search servers"), "hang");
    await user.click(screen.getByRole("button", { name: /search servers/i }));
    expect(seen).toEqual(expect.arrayContaining(["", "hang"]));
  });

  it("shows a graceful local empty state when VITE_GRAM_API_URL is unset", async () => {
    const runtime = composerRuntime({ kind: "channel" });
    runtime.apiUrl = null;
    renderApp("/servers/server-1/channel-1", runtime);
    expect(await screen.findByRole("heading", { name: /server browser/i })).toBeInTheDocument();
    expect(screen.getByText(/server discovery needs the Gram API/i)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Hangout" })).toBeInTheDocument();
    expect(screen.getByLabelText("Channel message")).toBeInTheDocument();
  });
});
