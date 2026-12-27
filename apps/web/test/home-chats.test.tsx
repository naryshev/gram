import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
    expect((await screen.findAllByText("You (0.0.1234)")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Saved Notes").length).toBeGreaterThan(0);
    expect(screen.getByRole("navigation", { name: "Direct messages" })).toHaveTextContent("0.0.5678");
    expect(screen.getByRole("navigation", { name: "Groups" })).toHaveTextContent("Crew");
    expect(screen.queryByRole("heading", { name: "Wallet Discovery" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Friends" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Hedera account ID")).not.toBeInTheDocument();
  });

  it("creates a group chat from Home", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    const createGroup = vi.fn(async (name: string) => ({
      id: "group-1",
      name,
      topicId: "0.0.8002",
      owner: "0.0.1234",
      members: ["0.0.1234", "0.0.5678"],
      kind: "group" as const,
    }));
    runtime.chat.createGroup = createGroup;
    renderApp("/", runtime);
    await user.type(await screen.findByLabelText("Group name"), "Crew");
    await user.type(screen.getByLabelText("Group member account IDs"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /create group/i }));
    expect(createGroup).toHaveBeenCalled();
  });
});
