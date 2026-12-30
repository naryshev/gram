import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { renderApp } from "./render-app.js";

describe("primary navigation", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("shows only Home and Connect in the main nav", () => {
    renderApp("/chats");
    const nav = screen.getByRole("navigation", { name: "App" });
    expect(nav.querySelector('[aria-label="Chats"]')).not.toBeNull();
    expect(nav.querySelector('[aria-label="Connect"]')).not.toBeNull();
    expect(nav.querySelector('[aria-label="Settings"]')).not.toBeNull();
    expect(nav).not.toHaveTextContent("Servers");
    expect(nav).not.toHaveTextContent("Groups");
    expect(nav).not.toHaveTextContent("Devices");
  });

  it("opens Settings from the profile footer gear and keeps Devices reachable there", async () => {
    const user = userEvent.setup();
    renderApp("/chats");
    expect(screen.getByRole("link", { name: "Settings" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /linked devices/i })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: /linked devices/i }));
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
  });

  it("keeps the /devices, /groups, /servers, and /i/:code routes working when opened directly", async () => {
    const devices = renderApp("/devices");
    expect(await screen.findByRole("heading", { name: "Devices" })).toBeInTheDocument();
    devices.unmount();

    const groups = renderApp("/groups");
    expect(await screen.findByRole("heading", { name: /create a group/i })).toBeInTheDocument();
    groups.unmount();

    const servers = renderApp("/servers");
    expect(await screen.findByRole("heading", { name: /server browser/i })).toBeInTheDocument();
    servers.unmount();

    renderApp("/i/abcdefghijklmnopqrstuv");
    expect(await screen.findByRole("heading", { name: /invite/i })).toBeInTheDocument();
  });

  it("highlights Home on /chats and /groups, and leaves Servers routes without a Servers tab", () => {
    const chats = renderApp("/chats/0.0.1234");
    expect(
      screen.getByRole("navigation", { name: "App" }).querySelector('[aria-current="page"]'),
    ).toHaveAttribute("aria-label", "Chats");
    chats.unmount();

    const groups = renderApp("/groups");
    expect(
      screen.getByRole("navigation", { name: "App" }).querySelector('[aria-current="page"]'),
    ).toHaveAttribute("aria-label", "Chats");
    groups.unmount();

    renderApp("/i/abcdefghijklmnopqrstuv");
    const nav = screen.getByRole("navigation", { name: "App" });
    expect(nav.querySelector('[aria-label="Chats"]')).not.toBeNull();
    expect(nav.querySelector('[aria-label="Connect"]')).not.toBeNull();
    expect(nav).not.toHaveTextContent("Servers");
    expect(nav.querySelector('[aria-current="page"]')).toBeNull();
  });
});
