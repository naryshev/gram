import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

describe("Communities route (/servers)", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renders Communities index fallback when no community is selected", async () => {
    const runtime = composerRuntime({ kind: "channel" });
    renderApp("/servers", runtime);
    expect(await screen.findByRole("heading", { name: "Communities" })).toBeInTheDocument();
  });

  it("renders channel composer on /servers/:serverId/:channelId when member can post", async () => {
    const runtime = composerRuntime({ kind: "channel" });
    runtime.apiUrl = null;
    renderApp("/servers/server-1/channel-1", runtime);
    expect(await screen.findByLabelText("Channel message")).toBeInTheDocument();
  });
});
