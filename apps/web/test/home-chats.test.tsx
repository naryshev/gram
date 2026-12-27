import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

describe("Home chat inbox", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows Saved Notes, DMs, and groups without Wallet Discovery or Friends panels", async () => {
    const runtime = composerRuntime({ kind: "group" });
    useSession.getState().openThread("0.0.5678");
    renderApp("/chats", runtime);
    expect((await screen.findAllByText("Saved Notes · You")).length).toBeGreaterThan(0);
    expect(screen.getByRole("navigation", { name: "Direct messages" })).toHaveTextContent(
      "0.0.5678",
    );
    expect(screen.getByRole("navigation", { name: "Groups" })).toHaveTextContent("Crew");
    expect(screen.queryByRole("heading", { name: "Wallet Discovery" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Friends" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Hedera account ID")).not.toBeInTheDocument();
  });

  it("does not render the New group chat creation card on Home", async () => {
    renderApp("/", composerRuntime());
    expect((await screen.findAllByText("Saved Notes · You")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("heading", { name: "New group chat" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Group name")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Group member account IDs")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /create group/i })).not.toBeInTheDocument();
  });

  it("does not render the New group chat creation card on an open Home DM", async () => {
    useSession.getState().openThread("0.0.5678");
    renderApp("/chats/0.0.5678", composerRuntime());
    expect(await screen.findByRole("log", { name: "Messages" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "New group chat" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Group name")).not.toBeInTheDocument();
  });
});
