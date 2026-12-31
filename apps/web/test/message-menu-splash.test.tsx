import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { setSplashShownForTests } from "../src/components/SplashGate.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

async function bubbleText(text: string) {
  const log = await screen.findByRole("log", { name: "Messages" });
  return within(log).getByText(text);
}

function seedThread() {
  useSession.getState().openThread("0.0.5678");
  useSession.getState().appendMessage("0.0.5678", {
    from: "0.0.1234",
    text: "yo",
    sentAt: "2026-12-27T20:15:00.000Z",
    id: "msg-yo",
  });
  useSession.getState().appendMessage("0.0.5678", {
    from: "0.0.5678",
    text: "hey",
    sentAt: "2026-12-27T20:16:00.000Z",
    id: "msg-hey",
  });
}

describe("message context menu", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    seedThread();
  });

  it("opens on long-press of a bubble", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    const bubble = (await bubbleText("hey")).closest(".message-bubble-wrap") as HTMLElement;
    fireEvent.pointerDown(bubble, { pointerType: "touch", button: 0, clientX: 40, clientY: 200 });
    expect(bubble).toHaveClass("mcm-pressing");
    expect(await screen.findByRole("menu", { name: "Message actions" })).toBeInTheDocument();
  });

  it("opens on contextmenu (right-click)", async () => {
    renderApp("/chats/0.0.5678", composerRuntime());
    const bubble = (await bubbleText("hey")).closest(".message-bubble-wrap") as HTMLElement;
    fireEvent.contextMenu(bubble);
    expect(await screen.findByRole("menu", { name: "Message actions" })).toBeInTheDocument();
  });

  it("opens from the ⋯ button and shows Edit only on own messages", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime());
    const own = (await bubbleText("yo")).closest(".message-row") as HTMLElement;
    await user.click(within(own).getByRole("button", { name: "Message actions" }));
    let dialog = await screen.findByRole("menu", { name: "Message actions" });
    expect(within(dialog).getByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("menuitem", { name: "Reply" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("menuitem", { name: "Select" })).toBeEnabled();
    expect(within(dialog).getByRole("menuitem", { name: "Info" })).toBeEnabled();
    expect(within(dialog).queryByRole("menuitem", { name: "Forward" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("menuitem", { name: "Star" })).not.toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "Message actions" })).not.toBeInTheDocument();
    });

    const incoming = (await bubbleText("hey")).closest(".message-row") as HTMLElement;
    await user.click(within(incoming).getByRole("button", { name: "Message actions" }));
    dialog = await screen.findByRole("menu", { name: "Message actions" });
    expect(within(dialog).queryByRole("menuitem", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime());
    const own = (await bubbleText("yo")).closest(".message-row") as HTMLElement;
    const trigger = within(own).getByRole("button", { name: "Message actions" });
    await user.click(trigger);
    await screen.findByRole("menu", { name: "Message actions" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "Message actions" })).not.toBeInTheDocument();
    });
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("copies text and shows a Copied toast", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderApp("/chats/0.0.5678", composerRuntime());
    const incoming = (await bubbleText("hey")).closest(".message-row") as HTMLElement;
    await user.click(within(incoming).getByRole("button", { name: "Message actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("hey");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });
});

describe("splash gating", () => {
  beforeEach(() => {
    useSession.getState().reset();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 404 })));
    setSplashShownForTests(false);
  });

  it("shows on a cold launch and routes a signed-in tap to Chats", async () => {
    const runtime = composerRuntime();
    runtime.connector.restore = async () => createMemorySession({ accountId: "0.0.1234" });
    renderApp("/", runtime);
    const splash = await screen.findByTestId("splash-screen");
    expect(within(splash).getByText("Tap to enter")).toBeInTheDocument();
    fireEvent.click(within(splash).getByRole("button", { name: "Tap to enter Gram" }));
    await waitFor(() => expect(screen.queryByTestId("splash-screen")).not.toBeInTheDocument());
    expect(await screen.findByTestId("mobile-swipe-track").catch(() => null) ?? document.querySelector(".chat-list-pane")).not.toBeNull();
  });

  it("routes a signed-out tap to Connect", async () => {
    const runtime = composerRuntime();
    runtime.connector.restore = async () => null;
    renderApp("/", runtime);
    const splash = await screen.findByTestId("splash-screen");
    await waitFor(() => expect(within(splash).getByText("Tap to enter")).toBeInTheDocument());
    // Let the restore check settle.
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(within(splash).getByRole("button", { name: "Tap to enter Gram" }));
    await waitFor(() => expect(screen.queryByTestId("splash-screen")).not.toBeInTheDocument());
    expect((await screen.findAllByText(/Connect/i)).length).toBeGreaterThan(0);
  });

  it("shows a spinner when tapped while the session check is pending", async () => {
    const runtime = composerRuntime();
    const resolvers: Array<(value: null) => void> = [];
    runtime.connector.restore = () =>
      new Promise((resolve) => {
        resolvers.push(resolve);
      });
    renderApp("/", runtime);
    const splash = await screen.findByTestId("splash-screen");
    fireEvent.click(within(splash).getByRole("button", { name: "Tap to enter Gram" }));
    expect(await within(splash).findByRole("status", { name: "Checking your session" })).toBeInTheDocument();
    await act(async () => {
      for (const resolve of resolvers) resolve(null);
    });
    await waitFor(() => expect(screen.queryByTestId("splash-screen")).not.toBeInTheDocument());
  });

  it("does not show again after it has been shown in this session", async () => {
    setSplashShownForTests(true);
    renderApp("/chats", composerRuntime());
    await screen.findByRole("heading", { level: 1, name: "Chats" }).catch(() => null);
    expect(screen.queryByTestId("splash-screen")).not.toBeInTheDocument();
  });

  it("skips the splash on the connect deep link", async () => {
    renderApp("/connect", composerRuntime());
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("splash-screen")).not.toBeInTheDocument();
  });
});
