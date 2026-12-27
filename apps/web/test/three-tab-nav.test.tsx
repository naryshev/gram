import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { renderApp } from "./render-app.js";

describe("3-tab navigation", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows only Home, Connect, and Servers in the main nav", () => {
    renderApp("/chats");
    const nav = screen.getByRole("navigation", { name: "App" });
    const labels = [...nav.querySelectorAll("a")].map((link) => link.textContent);
    expect(labels).toEqual(["Home", "Connect", "Servers"]);
    expect(nav).not.toHaveTextContent("Chats");
    expect(nav).not.toHaveTextContent("Groups");
    expect(nav).not.toHaveTextContent("Settings");
    expect(nav).not.toHaveTextContent("Devices");
  });

  it("opens Settings from the profile footer gear and keeps Devices reachable there", async () => {
    const user = userEvent.setup();
    renderApp("/chats");
    expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /manage devices/i })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: /manage devices/i }));
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
  });

  it("keeps the /devices and /groups routes working when opened directly", async () => {
    renderApp("/devices");
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    renderApp("/groups");
    expect(await screen.findByRole("heading", { name: /create a group/i })).toBeInTheDocument();
  });

  it("highlights Home on /chats and /groups, and Servers on /i/:code", () => {
    const chats = renderApp("/chats/0.0.1234");
    expect(
      screen.getByRole("navigation", { name: "App" }).querySelector('[aria-current="page"]'),
    ).toHaveTextContent("Home");
    chats.unmount();

    const groups = renderApp("/groups");
    expect(
      screen.getByRole("navigation", { name: "App" }).querySelector('[aria-current="page"]'),
    ).toHaveTextContent("Home");
    groups.unmount();

    renderApp("/i/abcdefghijklmnopqrstuv");
    expect(
      screen.getByRole("navigation", { name: "App" }).querySelector('[aria-current="page"]'),
    ).toHaveTextContent("Servers");
  });
});
