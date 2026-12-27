import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

describe("Connect new group chat", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renders the New group chat creation card on Connect", async () => {
    renderApp("/network", composerRuntime());
    expect(await screen.findByRole("heading", { name: "New group chat" })).toBeInTheDocument();
    expect(screen.getByLabelText("Group name")).toBeInTheDocument();
    expect(screen.getByLabelText("Group member account IDs")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /create group/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Wallet directory" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Friends" })).toBeInTheDocument();
  });

  it("creates a group chat from Connect with native 0.0.x member IDs", async () => {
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
    renderApp("/network", runtime);
    await user.type(await screen.findByLabelText("Group name"), "Crew");
    await user.type(screen.getByLabelText("Group member account IDs"), "0.0.5678");
    await user.click(screen.getByRole("button", { name: /create group/i }));
    expect(createGroup).toHaveBeenCalledWith("Crew", ["0.0.5678"]);
  });

  it("rejects a 0x group member account on Connect", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    const createGroup = vi.fn();
    runtime.chat.createGroup = createGroup;
    renderApp("/network", runtime);
    await user.type(await screen.findByLabelText("Group name"), "Crew");
    await user.type(
      screen.getByLabelText("Group member account IDs"),
      "0x52908400098527886E0F7030069857D2E4169EE7",
    );
    await user.click(screen.getByRole("button", { name: /create group/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(EVM_ACCOUNT_MESSAGE);
    expect(createGroup).not.toHaveBeenCalled();
  });
});
