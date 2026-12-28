import { screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

function runtimeWithAvatar(avatarUrl: string | null) {
  const runtime = composerRuntime();
  runtime.profileProviders = [
    {
      id: "hashpack",
      walletName: "HashPack",
      async getProfile(accountId: string) {
        if (accountId !== "0.0.1234") return null;
        return {
          accountId,
          displayName: "wunno.hbar",
          avatarUrl,
          bio: "Notes to self",
          sourceWallet: "HashPack",
        };
      },
    },
  ];
  return runtime;
}

describe("self-chat You header", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("renames the self-chat row, header, and composer to You", async () => {
    renderApp("/chats/0.0.1234", composerRuntime());
    const list = await screen.findByRole("navigation", { name: "Conversations" });
    expect(within(list).getByRole("link", { name: "You" })).toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: "Saved Notes · You" })).not.toBeInTheDocument();
    const header = await screen.findByRole("banner");
    expect(header).toHaveTextContent("You");
    expect(header).not.toHaveTextContent("Saved Notes");
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Message yourself")).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Type a message")).not.toBeInTheDocument();
  });

  it("renders the logged-in wallet avatar in the self-chat header", async () => {
    renderApp("/chats/0.0.1234", runtimeWithAvatar("https://cdn.example/self.png"));
    const header = await screen.findByRole("banner");
    await waitFor(() => {
      expect(header.querySelector("img.thread-avatar")).toHaveAttribute(
        "src",
        "https://cdn.example/self.png",
      );
    });
    expect(header.querySelector(".thread-avatar")).not.toHaveTextContent("Y");
  });

  it("falls back to a Y initial when the self-chat wallet has no avatar", async () => {
    renderApp("/chats/0.0.1234", runtimeWithAvatar(null));
    const header = await screen.findByRole("banner");
    await waitFor(() => {
      expect(header.querySelector(".thread-avatar")).toHaveTextContent("Y");
    });
    expect(header.querySelector("img.thread-avatar")).toBeNull();
  });
});
