import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { readGroupSettings } from "../src/lib/group-settings.js";
import { notificationsEnabled } from "../src/lib/notifications.js";
import { readThreadPrefs } from "../src/lib/thread-prefs.js";
import { groupThreadKey, useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const css = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/styles/app.css"),
  "utf8",
);

describe("streamlined composer + Send payment in + menu", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("opens the live HBAR payment stepper from the streamlined + menu in DMs", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.5678", composerRuntime());

    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: "Composer actions" }));
    const menu = screen.getByRole("menu", { name: "Composer actions" });
    expect(within(menu).getByRole("menuitem", { name: "Attach files" })).toBeInTheDocument();
    const payItem = within(menu).getByRole("menuitem", { name: "Send payment" });
    await user.click(payItem);

    expect(await screen.findByRole("button", { name: /^send ℏ$/i })).toBeInTheDocument();
  });

  it("shows a graceful disabled Send payment hint in self-chat", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234", composerRuntime());

    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: "Composer actions" }));
    const menu = screen.getByRole("menu", { name: "Composer actions" });
    expect(within(menu).getByRole("menuitem", { name: "Attach files" })).toBeInTheDocument();
    expect(within(menu).getByText("Open a DM to send HBAR")).toBeInTheDocument();
  });
});

describe("sidebar chat row three-dots menu", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("supports Mute/Unmute, Mark as unread/read with Unread filter, and Delete", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", {
      from: "0.0.1234",
      text: "hello there",
      sentAt: "2026-12-27T20:15:00.000Z",
    });

    renderApp("/chats/0.0.5678", composerRuntime());
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    const peerOptions = within(nav).getByRole("button", { name: "Chat options for 0.0.5678" });
    expect(peerOptions).toHaveTextContent("⋯");

    // Mute notifications
    await user.click(peerOptions);
    const menu = screen.getByRole("menu", { name: "Chat options for 0.0.5678" });
    await user.click(within(menu).getByRole("menuitem", { name: "Mute notifications" }));
    expect(readThreadPrefs("0.0.1234")["0.0.5678"]?.muted).toBe(true);
    expect(notificationsEnabled("0.0.1234", "0.0.5678")).toBe(false);
    expect(within(nav).getByLabelText("Notifications muted")).toBeInTheDocument();

    // Unmute notifications
    await user.click(peerOptions);
    await user.click(
      within(screen.getByRole("menu", { name: "Chat options for 0.0.5678" })).getByRole(
        "menuitem",
        { name: "Unmute notifications" },
      ),
    );
    expect(readThreadPrefs("0.0.1234")["0.0.5678"]?.muted).toBe(false);
    expect(notificationsEnabled("0.0.1234", "0.0.5678")).toBe(true);

    // Mark as unread + verify Unread filter pill shows it
    await user.click(peerOptions);
    await user.click(
      within(screen.getByRole("menu", { name: "Chat options for 0.0.5678" })).getByRole(
        "menuitem",
        { name: "Mark as unread" },
      ),
    );
    expect(readThreadPrefs("0.0.1234")["0.0.5678"]?.markedUnread).toBe(true);
    const unreadPill = screen.getByRole("button", { name: "Unread" });
    await user.click(unreadPill);
    expect(within(nav).getByRole("link", { name: "0.0.5678" })).toBeInTheDocument();
    expect(within(nav).queryByRole("link", { name: "You" })).not.toBeInTheDocument();

    // Mark as read removes it from Unread filter
    await user.click(within(nav).getByRole("button", { name: "Chat options for 0.0.5678" }));
    await user.click(
      within(screen.getByRole("menu", { name: "Chat options for 0.0.5678" })).getByRole(
        "menuitem",
        { name: "Mark as read" },
      ),
    );
    expect(within(nav).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();

    // Switch back to All and Delete the active chat
    await user.click(screen.getByRole("button", { name: "All" }));
    await user.click(within(nav).getByRole("button", { name: "Chat options for 0.0.5678" }));
    await user.click(
      within(screen.getByRole("menu", { name: "Chat options for 0.0.5678" })).getByRole(
        "menuitem",
        { name: "Delete" },
      ),
    );
    expect(readThreadPrefs("0.0.1234")["0.0.5678"]?.deleted).toBe(true);
    expect(within(nav).queryByRole("link", { name: "0.0.5678" })).not.toBeInTheDocument();
  });

  it("closes sidebar chat options menu on Escape and outside click", async () => {
    const user = userEvent.setup();
    renderApp("/chats/0.0.1234", composerRuntime());
    const nav = await screen.findByRole("navigation", { name: "Conversations" });
    const selfOptions = within(nav).getByRole("button", { name: "Chat options for You" });

    await user.click(selfOptions);
    expect(screen.getByRole("menu", { name: "Chat options for You" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { name: "Chat options for You" })).not.toBeInTheDocument();

    await user.click(selfOptions);
    expect(screen.getByRole("menu", { name: "Chat options for You" })).toBeInTheDocument();
    await user.click(screen.getByRole("log", { name: "Messages" }));
    expect(screen.queryByRole("menu", { name: "Chat options for You" })).not.toBeInTheDocument();
  });
});

describe("group settings, admin customization, Media tab, and centered system notices", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("allows admin to edit group name, about, and avatar and appends centered system notices", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime({ kind: "group" });
    renderApp("/groups/group-1", runtime);

    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await user.click(within(inspector).getByRole("tab", { name: "Settings" }));

    expect(within(inspector).getByText("Admin")).toBeInTheDocument();

    // Edit group name and About
    const nameInput = within(inspector).getByLabelText("Edit group name");
    const aboutInput = within(inspector).getByLabelText("Group about");
    await user.clear(nameInput);
    await user.type(nameInput, "Launch Team");
    await user.clear(aboutInput);
    await user.type(aboutInput, "Shipping Gram v1");
    await user.click(within(inspector).getByRole("button", { name: "Save changes" }));

    expect(readGroupSettings("0.0.1234")["group-1"]?.name).toBe("Launch Team");
    expect(readGroupSettings("0.0.1234")["group-1"]?.about).toBe("Shipping Gram v1");

    // Verify centered system notices in the chat log match tombstone pattern
    const log = screen.getByRole("log", { name: "Group messages" });
    const nameNotice = within(log).getByText("0.0.1234 changed the group name to Launch Team");
    const aboutNotice = within(log).getByText("0.0.1234 updated the group about");
    expect(nameNotice.closest(".message-tombstone")).not.toBeNull();
    expect(aboutNotice.closest(".message-tombstone")).not.toBeNull();
    expect(
      within(nameNotice.closest(".message-tombstone") as HTMLElement).getByText(/\d{1,2}:\d{2}/),
    ).toHaveClass("message-tombstone-stamp");

    // Upload a group photo
    const fileInput = within(inspector).getByLabelText("Upload group photo") as HTMLInputElement;
    const pngFile = new File(["fake-png-bytes"], "avatar.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    await within(inspector).findByText("Photo ready. Save changes to apply it.");
    await user.click(within(inspector).getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(within(log).getByText("0.0.1234 updated the group photo")).toBeInTheDocument();
    });
    expect(readGroupSettings("0.0.1234")["group-1"]?.avatarDataUrl).toMatch(/^data:image\//);

    // Header and sidebar render updated group name & avatar
    const header = screen.getByRole("banner");
    expect(header).toHaveTextContent("Launch Team");
    expect(header.querySelector("img.thread-avatar")).not.toBeNull();

    // Remove photo
    await user.click(within(inspector).getByRole("button", { name: "Remove photo" }));
    await user.click(within(inspector).getByRole("button", { name: "Save changes" }));
    expect(within(log).getByText("0.0.1234 removed the group photo")).toBeInTheDocument();
    expect(readGroupSettings("0.0.1234")["group-1"]?.avatarDataUrl).toBeNull();
  });

  it("shows read-only group settings for non-admin members", async () => {
    const user = userEvent.setup();
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.5678" }));
    const runtime = composerRuntime({ kind: "group" });
    renderApp("/groups/group-1", runtime);

    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    const inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await user.click(within(inspector).getByRole("tab", { name: "Settings" }));

    expect(
      within(inspector).getByText("Only the group admin can edit group settings."),
    ).toBeInTheDocument();
    expect(within(inspector).queryByLabelText("Edit group name")).not.toBeInTheDocument();
    expect(within(inspector).queryByLabelText("Upload group photo")).not.toBeInTheDocument();
    expect(within(inspector).getByText("No description yet.")).toBeInTheDocument();
  });

  it("shows shared media in the Media tab with preview and empty state", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime({ kind: "group" });
    const { unmount } = renderApp("/groups/group-1", runtime);

    await user.click(await screen.findByRole("button", { name: "Conversation details" }));
    let inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await user.click(within(inspector).getByRole("tab", { name: "Media" }));
    expect(within(inspector).getByText("No shared media yet.")).toBeInTheDocument();
    unmount();

    // Seed a shared image in the group thread
    useSession.getState().appendMessage(groupThreadKey("group-1"), {
      from: "0.0.1234",
      attachment: {
        v: 1,
        t: "attach",
        id: "att-1",
        blob: "blob-1",
        name: "roadmap.png",
        mime: "image/png",
        size: 4096,
        key: "k",
        nonce: "n",
        ct_sha256: "h",
      },
    });
    renderApp("/groups/group-1", runtime);
    inspector = await screen.findByRole("complementary", { name: "Conversation inspector" });
    await user.click(within(inspector).getByRole("tab", { name: "Media" }));
    const tile = within(inspector).getByRole("button", { name: /roadmap\.png/i });
    await user.click(tile);
    const preview = within(inspector).getByRole("region", { name: "Media preview" });
    expect(within(preview).getByText("roadmap.png")).toBeInTheDocument();
    expect(css).toMatch(/\.inspector-media-grid/);
    expect(css).toMatch(/\.thread-row-actions/);
  });
});
