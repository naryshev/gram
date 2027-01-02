import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { applyMessageUx, messageKey, readMessageUx } from "../src/lib/message-ux.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"] as const;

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

describe("message action menu, tombstones, timestamps, and reactions", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("opens a three-dots menu with quick reactions and Delete", async () => {
    const user = userEvent.setup();
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());

    const outgoing = await screen.findByText("yo");
    const row = outgoing.closest(".message-row");
    expect(row).not.toBeNull();
    const actions = within(row as HTMLElement).getByRole("button", { name: "Message actions" });
    expect(actions.querySelector("svg")).not.toBeNull();
    expect(actions).toHaveAttribute("aria-haspopup", "menu");
    const incoming = within(screen.getByRole("log", { name: "Messages" }))
      .getByText("hey")
      .closest(".message-row") as HTMLElement;
    expect(within(incoming).getByRole("button", { name: "Message actions" }).querySelector("svg")).not.toBeNull();

    await user.click(within(row as HTMLElement).getByRole("button", { name: "Add reaction" }));
    const menu = await screen.findByRole("dialog", { name: "Add reaction" });
    for (const emoji of QUICK_REACTIONS) {
      expect(within(menu).getByRole("button", { name: `React with ${emoji}` })).toBeInTheDocument();
    }
    fireEvent.keyDown(document, { key: "Escape" });
    await user.click(actions);
    const actionMenu = await screen.findByRole("menu", { name: "Message actions" });
    expect(within(actionMenu).getByRole("menuitem", { name: "Unsend" })).toBeInTheDocument();
  });

  it("closes the action menu on Escape and outside click", async () => {
    const user = userEvent.setup();
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());

    const outgoing = await screen.findByText("yo");
    const actions = within(outgoing.closest(".message-row") as HTMLElement).getByRole("button", {
      name: "Message actions",
    });
    await user.click(actions);
    expect(screen.getByRole("menu", { name: "Message actions" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "Message actions" })).not.toBeInTheDocument();
    });

    await user.click(actions);
    expect(screen.getByRole("menu", { name: "Message actions" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "Message actions" })).not.toBeInTheDocument();
    });
  });

  it("keeps the action button keyboard reachable without shifting layout", async () => {
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());
    const actions = await screen.findAllByRole("button", { name: "Message actions" });
    expect(actions.length).toBeGreaterThan(0);
    actions[0]?.focus();
    expect(actions[0]).toHaveFocus();
    expect(css).toMatch(/\.message-actions \{[^}]*position:\s*absolute/);
    expect(css).toMatch(/\.message-menu \{[^}]*min-width:\s*236px/);
    expect(css).toMatch(/@media \(hover:\s*none\)[\s\S]*\.message-actions \{[^}]*opacity:\s*1/);
  });

  it("shows one centered timestamp for a group and none beside each bubble", async () => {
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());
    const outgoing = await screen.findByText("yo");
    const log = screen.getByRole("log", { name: "Messages" });
    expect(outgoing.closest(".message-row")).toHaveClass("me");
    expect(within(log).getAllByTestId("message-time-separator")).toHaveLength(1);
    for (const row of log.querySelectorAll(".message-row")) {
      expect(row.querySelector("time")).toBeNull();
      expect(row.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    }
  });

  it("replaces a deleted message with an in-place placeholder without a timestamp", async () => {
    const user = userEvent.setup();
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());

    const outgoing = await screen.findByText("yo");
    const row = outgoing.closest(".message-row") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Message actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Unsend" }));
    await user.click(await screen.findByRole("button", { name: "Delete for me" }));

    expect(screen.queryByText("yo")).not.toBeInTheDocument();
    const placeholder = await screen.findByText("🚫 You deleted this message");
    expect(placeholder).toHaveClass("bubble-deleted-copy");
    const deleted = placeholder.closest(".message-row") as HTMLElement;
    expect(deleted).toHaveClass("is-deleted");
    expect(deleted).toHaveClass("me");
    expect(deleted.querySelector("time")).toBeNull();
    expect(within(deleted).queryByRole("button", { name: "Message actions" })).not.toBeInTheDocument();
  });

  it("persists deleted state so a later thread reload keeps the in-place placeholder", async () => {
    const user = userEvent.setup();
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());
    const outgoing = await screen.findByText("yo");
    await user.click(
      within(outgoing.closest(".message-row") as HTMLElement).getByRole("button", {
        name: "Message actions",
      }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Unsend" }));
    await user.click(await screen.findByRole("button", { name: "Delete for me" }));
    await screen.findByText("🚫 You deleted this message");

    const stored = readMessageUx("0.0.1234");
    const key = messageKey({ from: "0.0.1234", text: "yo", id: "msg-yo" });
    expect(stored["0.0.5678"]?.[key]?.deleted).toBe(true);
    expect(stored["0.0.5678"]?.[key]?.deletedAt).toEqual(expect.any(String));
    expect(stored["0.0.5678"]?.[key]?.deletedBy).toBe("0.0.1234");

    useSession.getState().setThread("0.0.5678", [
      { from: "0.0.1234", text: "yo", id: "msg-yo", sentAt: "2026-12-27T20:15:00.000Z" },
      { from: "0.0.5678", text: "hey", id: "msg-hey", sentAt: "2026-12-27T20:16:00.000Z" },
    ]);
    await waitFor(() => {
      expect(screen.getByText("🚫 You deleted this message")).toBeInTheDocument();
    });
    expect(screen.queryByText("yo")).not.toBeInTheDocument();
  });

  it("adds a bottom-right reaction badge and toggles it off on click", async () => {
    const user = userEvent.setup();
    seedThread();
    renderApp("/chats/0.0.5678", composerRuntime());

    const outgoing = await screen.findByText("yo");
    const row = outgoing.closest(".message-row") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Add reaction" }));
    await user.click(screen.getByRole("button", { name: "React with 👍" }));

    const badge = await screen.findByRole("button", { name: "👍 reaction" });
    expect(badge).toHaveClass("reaction-badge");
    expect(row).toHaveClass("has-reactions");
    expect(css).toMatch(/\.reaction-cluster \{[^}]*bottom:/);
    expect(css).toMatch(/\.reaction-cluster \{[^}]*right:/);
    expect(css).toMatch(/\.message-row\.has-reactions \{[^}]*padding-bottom:/);

    await user.click(badge);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "👍 reaction" })).not.toBeInTheDocument();
    });
  });

  it("shows a count when more than one person uses the same reaction", async () => {
    seedThread();
    useSession.getState().setThread("0.0.5678", [
      {
        from: "0.0.1234",
        text: "yo",
        id: "msg-yo",
        sentAt: "2026-12-27T20:15:00.000Z",
        reactions: [{ emoji: "❤️", accounts: ["0.0.1234", "0.0.5678"] }],
      },
    ]);
    renderApp("/chats/0.0.5678", composerRuntime());
    const badge = await screen.findByRole("button", { name: "❤️ reaction" });
    expect(badge).toHaveTextContent("❤️");
    expect(badge).toHaveTextContent("2");
  });

  it("keeps multiple distinct emoji reactions anchored to the bubble corner", async () => {
    seedThread();
    useSession.getState().setThread("0.0.5678", [
      {
        from: "0.0.1234",
        text: "yo",
        id: "msg-yo",
        sentAt: "2026-12-27T20:15:00.000Z",
        reactions: [
          { emoji: "👍", accounts: ["0.0.1234"] },
          { emoji: "😂", accounts: ["0.0.5678"] },
        ],
      },
    ]);
    renderApp("/chats/0.0.5678", composerRuntime());
    const cluster = await screen.findByLabelText("Message reactions");
    expect(cluster).toHaveClass("reaction-cluster");
    expect(within(cluster).getByRole("button", { name: "👍 reaction" })).toBeInTheDocument();
    expect(within(cluster).getByRole("button", { name: "😂 reaction" })).toBeInTheDocument();
    expect(css).toMatch(/\.reaction-cluster \{[^}]*position:\s*absolute/);
  });

  it("overlays persisted reactions onto loaded bubbles", () => {
    const overlaid = applyMessageUx(
      "0.0.1234",
      "0.0.5678",
      [{ from: "0.0.1234", text: "yo", id: "msg-yo" }],
      {
        "0.0.5678": {
          "msg-yo": {
            reactions: [{ emoji: "🙏", accounts: ["0.0.1234"] }],
          },
        },
      },
    );
    expect(overlaid[0]?.reactions).toEqual([{ emoji: "🙏", accounts: ["0.0.1234"] }]);
  });
});
