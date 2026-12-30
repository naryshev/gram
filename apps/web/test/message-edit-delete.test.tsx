import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import {
  decodeAppMessage,
  encodeDeleteMessage,
  encodeEditMessage,
  encodeTextMessage,
} from "../src/lib/app-message.js";
import type { ChatBubble } from "../src/lib/chat-service.js";
import { canDeleteAllForEveryone } from "../src/lib/message-actions.js";
import {
  applyDeleteToBubbles,
  applyEditToBubbles,
  bufferPendingControl,
  drainPendingControls,
} from "../src/lib/message-control.js";
import {
  applyMessageUx,
  deletedPlaceholderCopy,
  messageKey,
  persistMessageUx,
  readMessageUx,
} from "../src/lib/message-ux.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

function renderApp(path: string, runtime = composerRuntime()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function seedDmThread(messages: ChatBubble[]) {
  useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
  useSession.getState().setThread("0.0.5678", messages);
}

describe("MLS edit & delete control protocol + authorization", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("encodes and decodes v1 edit and delete control messages with pad128", () => {
    const textBytes = encodeTextMessage("hello", "msg-1");
    expect(textBytes.length % 128).toBe(0);
    expect(decodeAppMessage(textBytes)).toEqual({
      v: 1,
      t: "text",
      id: "msg-1",
      body: "hello",
      re: null,
    });

    const editBytes = encodeEditMessage({
      targetId: "msg-1",
      rev: 1,
      body: "hello edited",
      editedAt: "2026-12-30T19:00:00.000Z",
      id: "edit-1",
    });
    expect(editBytes.length % 128).toBe(0);
    expect(decodeAppMessage(editBytes)).toEqual({
      v: 1,
      t: "edit",
      id: "edit-1",
      targetId: "msg-1",
      rev: 1,
      body: "hello edited",
      editedAt: "2026-12-30T19:00:00.000Z",
    });

    const delBytes = encodeDeleteMessage({
      targetId: "msg-1",
      deletedAt: "2026-12-30T19:05:00.000Z",
      id: "del-1",
    });
    expect(delBytes.length % 128).toBe(0);
    expect(decodeAppMessage(delBytes)).toEqual({
      v: 1,
      t: "delete",
      id: "del-1",
      targetId: "msg-1",
      deletedAt: "2026-12-30T19:05:00.000Z",
    });
  });

  it("rejects edits from anyone other than the MLS-authenticated original sender", () => {
    const original: ChatBubble[] = [
      {
        id: "msg-1",
        from: "0.0.1234",
        text: "original text",
        sentAt: "2026-12-30T18:00:00.000Z",
        consensusTimestamp: "1735581600.000000000",
      },
    ];
    const forged = applyEditToBubbles(
      original,
      { targetId: "msg-1", rev: 1, body: "tampered!", editedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.5678",
    );
    expect(forged.status).toBe("rejected");
    expect(forged.bubbles[0]?.text).toBe("original text");
    expect(forged.bubbles[0]?.editRev).toBeUndefined();
  });

  it("enforces strictly increasing revision ordering and keeps full revision history", () => {
    const initial: ChatBubble[] = [
      {
        id: "msg-1",
        from: "0.0.1234",
        text: "v0",
        sentAt: "2026-12-30T18:00:00.000Z",
        consensusTimestamp: "1735581600.000000000",
      },
    ];
    const r1 = applyEditToBubbles(
      initial,
      { targetId: "msg-1", rev: 1, body: "v1", editedAt: "2026-12-30T18:01:00.000Z" },
      "0.0.1234",
    );
    expect(r1.status).toBe("applied");
    expect(r1.updated?.text).toBe("v1");
    expect(r1.updated?.editRev).toBe(1);
    expect(r1.updated?.editHistory?.map((h) => [h.rev, h.text])).toEqual([
      [0, "v0"],
      [1, "v1"],
    ]);

    // Duplicate rev 1 rejected
    const dup = applyEditToBubbles(
      r1.bubbles,
      { targetId: "msg-1", rev: 1, body: "v1-dup", editedAt: "2026-12-30T18:02:00.000Z" },
      "0.0.1234",
    );
    expect(dup.status).toBe("rejected");
    expect(dup.bubbles[0]?.text).toBe("v1");

    // Rev 2 accepted
    const r2 = applyEditToBubbles(
      r1.bubbles,
      { targetId: "msg-1", rev: 2, body: "v2", editedAt: "2026-12-30T18:03:00.000Z" },
      "0.0.1234",
    );
    expect(r2.status).toBe("applied");
    expect(r2.updated?.text).toBe("v2");
    expect(r2.updated?.editHistory?.map((h) => [h.rev, h.text])).toEqual([
      [0, "v0"],
      [1, "v1"],
      [2, "v2"],
    ]);

    // Stale rev 1 after rev 2 rejected
    const stale = applyEditToBubbles(
      r2.bubbles,
      { targetId: "msg-1", rev: 1, body: "stale", editedAt: "2026-12-30T18:04:00.000Z" },
      "0.0.1234",
    );
    expect(stale.status).toBe("rejected");
    expect(stale.bubbles[0]?.text).toBe("v2");
  });

  it("rejects edits targeting a deleted message", () => {
    const bubbles: ChatBubble[] = [
      {
        id: "msg-del",
        from: "0.0.1234",
        deleted: true,
        deletedAt: "2026-12-30T18:05:00.000Z",
        deletedBy: "0.0.1234",
        deletedScope: "everyone",
        sentAt: "2026-12-30T18:00:00.000Z",
      },
    ];
    const res = applyEditToBubbles(
      bubbles,
      { targetId: "msg-del", rev: 1, body: "resurrect?", editedAt: "2026-12-30T18:06:00.000Z" },
      "0.0.1234",
    );
    expect(res.status).toBe("rejected");
    expect(res.bubbles[0]?.deleted).toBe(true);
    expect(res.bubbles[0]?.text).toBeUndefined();
  });

  it("handles out-of-order edit/delete arriving before the original message", () => {
    // Edit rev 2 and rev 1 arrive before msg-ooo exists
    bufferPendingControl("0.0.5678", "0.0.1234", {
      kind: "edit",
      sender: "0.0.1234",
      targetId: "msg-ooo",
      rev: 2,
      body: "second edit",
      at: "2026-12-30T18:02:00.000Z",
    });
    bufferPendingControl("0.0.5678", "0.0.1234", {
      kind: "edit",
      sender: "0.0.1234",
      targetId: "msg-ooo",
      rev: 1,
      body: "first edit",
      at: "2026-12-30T18:01:00.000Z",
    });
    // Unauthorized forged edit buffered too
    bufferPendingControl("0.0.5678", "0.0.1234", {
      kind: "edit",
      sender: "0.0.9999",
      targetId: "msg-ooo",
      rev: 3,
      body: "forged!",
      at: "2026-12-30T18:03:00.000Z",
    });

    const arrived: ChatBubble[] = [
      { id: "msg-ooo", from: "0.0.1234", text: "original", sentAt: "2026-12-30T18:00:00.000Z" },
    ];
    const drained = drainPendingControls("0.0.5678", "0.0.1234", arrived);
    expect(drained.bubbles[0]?.text).toBe("second edit");
    expect(drained.bubbles[0]?.editRev).toBe(2);
    expect(drained.bubbles[0]?.editHistory?.map((h) => [h.rev, h.text])).toEqual([
      [0, "original"],
      [1, "first edit"],
      [2, "second edit"],
    ]);
  });

  it("rejects tombstones from non-sender, keeps exact position, and purges content & edit history", () => {
    const bubbles: ChatBubble[] = [
      { id: "m1", from: "0.0.1234", text: "first", sentAt: "2026-12-30T18:00:00.000Z" },
      {
        id: "m2",
        from: "0.0.5678",
        text: "secret edited",
        sentAt: "2026-12-30T18:01:00.000Z",
        consensusTimestamp: "1735581660.000000000",
        editedAt: "2026-12-30T18:02:00.000Z",
        editRev: 1,
        editHistory: [
          { rev: 0, text: "secret original", editedAt: "2026-12-30T18:01:00.000Z" },
          { rev: 1, text: "secret edited", editedAt: "2026-12-30T18:02:00.000Z" },
        ],
      },
      { id: "m3", from: "0.0.1234", text: "third", sentAt: "2026-12-30T18:03:00.000Z" },
    ];

    // Non-sender rejected
    const denied = applyDeleteToBubbles(
      bubbles,
      { targetId: "m2", deletedAt: "2026-12-30T18:04:00.000Z" },
      "0.0.1234",
    );
    expect(denied.status).toBe("rejected");
    expect(denied.bubbles[1]?.text).toBe("secret edited");

    // Original sender accepted
    const accepted = applyDeleteToBubbles(
      bubbles,
      { targetId: "m2", deletedAt: "2026-12-30T18:04:00.000Z" },
      "0.0.5678",
    );
    expect(accepted.status).toBe("applied");
    // Position stability: m1, m2, m3 stay in exact indices 0, 1, 2
    expect(accepted.bubbles.map((b) => b.id)).toEqual(["m1", "m2", "m3"]);
    const tomb = accepted.bubbles[1]!;
    expect(tomb.deleted).toBe(true);
    expect(tomb.deletedBy).toBe("0.0.5678");
    expect(tomb.deletedAt).toBe("2026-12-30T18:04:00.000Z");
    expect(tomb.sentAt).toBe("2026-12-30T18:01:00.000Z");
    expect(tomb.consensusTimestamp).toBe("1735581660.000000000");
    // Content & edit history completely purged
    expect(tomb.text).toBeUndefined();
    expect(tomb.editHistory).toBeUndefined();
    expect(tomb.editRev).toBeUndefined();
    expect(tomb.editedAt).toBeUndefined();
    expect(JSON.stringify(tomb)).not.toContain("secret");

    // Placeholder copy: peer's message vs own message
    expect(deletedPlaceholderCopy(tomb, "0.0.1234")).toBe("This message was deleted");
    expect(deletedPlaceholderCopy(tomb, "0.0.5678")).toBe("🚫 You deleted this message");
  });

  it("persists edit history per account and purges it from localStorage on delete", () => {
    const target: ChatBubble = {
      id: "msg-persist",
      from: "0.0.1234",
      text: "edited body",
      sentAt: "2026-12-30T18:00:00.000Z",
      editedAt: "2026-12-30T18:01:00.000Z",
      editRev: 1,
      editHistory: [
        { rev: 0, text: "original body", editedAt: "2026-12-30T18:00:00.000Z" },
        { rev: 1, text: "edited body", editedAt: "2026-12-30T18:01:00.000Z" },
      ],
    };
    persistMessageUx("0.0.1234", "0.0.5678", target, {
      text: target.text,
      editedAt: target.editedAt,
      editRev: target.editRev,
      editHistory: target.editHistory,
    });

    // Reload hydration restores edit & history
    const rehydrated = applyMessageUx("0.0.1234", "0.0.5678", [
      { id: "msg-persist", from: "0.0.1234", text: "original body", sentAt: "2026-12-30T18:00:00.000Z" },
    ]);
    expect(rehydrated[0]?.text).toBe("edited body");
    expect(rehydrated[0]?.editRev).toBe(1);
    expect(rehydrated[0]?.editHistory).toHaveLength(2);

    // Persisting delete purges original & edited text from localStorage
    persistMessageUx("0.0.1234", "0.0.5678", target, {
      deleted: true,
      deletedAt: "2026-12-30T18:05:00.000Z",
      deletedBy: "0.0.1234",
      deletedScope: "everyone",
    });
    const raw = localStorage.getItem("gram-message-ux:0.0.1234") ?? "";
    expect(raw).not.toContain("original body");
    expect(raw).not.toContain("edited body");
    expect(readMessageUx("0.0.1234")["0.0.5678"]?.[messageKey(target)]?.deleted).toBe(true);
  });
});

describe("Edit bar, Info history, Multi-select & Delete sheet UI", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    useSession.getState().reset();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("edits an own message via the edit bar, shows Edited meta, and displays revision history in Info", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    runtime.chat.editMessage = vi.fn(async (_threadKey, target, newText) => ({
      ...target,
      text: newText,
      editedAt: "2026-12-30T19:10:00.000Z",
      editRev: (target.editRev ?? 0) + 1,
      editHistory: [
        { rev: 0, text: target.text ?? "", editedAt: target.sentAt ?? "2026-12-30T19:00:00.000Z" },
        { rev: 1, text: newText, editedAt: "2026-12-30T19:10:00.000Z" },
      ],
    }));

    seedDmThread([
      { id: "m1", from: "0.0.1234", text: "Sounds good!", sentAt: "2026-12-30T19:00:00.000Z" },
      { id: "m2", from: "0.0.5678", text: "See you then", sentAt: "2026-12-30T19:01:00.000Z" },
    ]);
    renderApp("/chats/0.0.5678", runtime);

    const own = (await screen.findByText("Sounds good!")).closest(".message-row") as HTMLElement;
    await user.click(within(own).getByRole("button", { name: "Message actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));

    const editBar = await screen.findByTestId("message-edit-bar");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Message actions" })).not.toBeInTheDocument();
    });
    const input = within(editBar).getByLabelText("Edit message");
    expect(input).toHaveValue("Sounds good!");
    await user.clear(input);
    await user.type(input, "Come at 9 am tomorrow!");
    await user.click(within(editBar).getByRole("button", { name: "Save edit" }));

    expect(
      await screen.findByText("Come at 9 am tomorrow!", { selector: ".bubble" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("message-edited-label")).toHaveTextContent(/^Edited /);
    expect(runtime.chat.editMessage).toHaveBeenCalledTimes(1);

    // Open Info to verify revision history
    const editedRow = screen.getByText("Come at 9 am tomorrow!", { selector: ".bubble" }).closest(".message-row") as HTMLElement;
    await user.click(within(editedRow).getByRole("button", { name: "Message actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Info" }));
    const info = await screen.findByTestId("message-info-dialog");
    expect(within(info).getByText("Original")).toBeInTheDocument();
    expect(within(info).getByText("Sounds good!")).toBeInTheDocument();
    expect(within(info).getByText("Revision 1")).toBeInTheDocument();
    expect(within(info).getByText("Come at 9 am tomorrow!")).toBeInTheDocument();
  });

  it("multi-select sheet shows Delete N for everyone ONLY when all selected messages are yours", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    runtime.chat.deleteMessageForEveryone = vi.fn(async (_threadKey, target) => ({
      id: target.id,
      from: target.from,
      sentAt: target.sentAt,
      deleted: true,
      deletedAt: "2026-12-30T19:15:00.000Z",
      deletedBy: "0.0.1234",
      deletedScope: "everyone" as const,
    }));

    const m1: ChatBubble = { id: "m1", from: "0.0.1234", text: "mine one", sentAt: "2026-12-30T19:00:00.000Z" };
    const m2: ChatBubble = { id: "m2", from: "0.0.1234", text: "mine two", sentAt: "2026-12-30T19:01:00.000Z" };
    const m3: ChatBubble = { id: "m3", from: "0.0.5678", text: "theirs", sentAt: "2026-12-30T19:02:00.000Z" };

    expect(canDeleteAllForEveryone([m1, m2], "0.0.1234")).toBe(true);
    expect(canDeleteAllForEveryone([m1, m3], "0.0.1234")).toBe(false);
    expect(canDeleteAllForEveryone([{ ...m1, deleted: true }], "0.0.1234")).toBe(false);

    seedDmThread([m1, m2, m3]);
    renderApp("/chats/0.0.5678", runtime);

    // Enter multi-select from m1
    const r1 = (await screen.findByText("mine one")).closest(".message-row") as HTMLElement;
    await user.click(within(r1).getByRole("button", { name: "Message actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Select multiple" }));

    expect(await screen.findByTestId("selection-bar")).toHaveTextContent("1 Selected");
    expect(screen.getByRole("button", { name: "Exit selection mode" })).toBeInTheDocument();

    // Select m2 (also mine) -> 2 Selected -> Delete 2 for everyone SHOULD appear
    const r2 = screen.getByText("mine two").closest(".message-row") as HTMLElement;
    await user.click(within(r2).getByRole("checkbox"));
    expect(screen.getByTestId("selection-bar")).toHaveTextContent("2 Selected");

    await user.click(screen.getByRole("button", { name: "Delete 2 selected messages" }));
    let sheet = await screen.findByTestId("delete-messages-sheet");
    expect(within(sheet).getByText("Delete 2 messages?")).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Delete 2 for everyone" })).toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Delete 2 for me" })).toBeInTheDocument();
    await user.click(within(sheet).getByRole("button", { name: "Cancel" }));

    // Now also select m3 (peer's message) -> 3 Selected -> Delete 3 for everyone MUST NOT appear
    const r3 = screen.getByText("theirs", { selector: ".bubble" }).closest(".message-row") as HTMLElement;
    await user.click(within(r3).getByRole("checkbox"));
    expect(screen.getByTestId("selection-bar")).toHaveTextContent("3 Selected");
    await user.click(screen.getByRole("button", { name: "Delete 3 selected messages" }));
    sheet = await screen.findByTestId("delete-messages-sheet");
    expect(within(sheet).getByText("Delete 3 messages?")).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: /for everyone/i })).not.toBeInTheDocument();
    expect(within(sheet).getByRole("button", { name: "Delete 3 for me" })).toBeInTheDocument();

    // Delete 3 for me replaces all 3 in place
    await user.click(within(sheet).getByRole("button", { name: "Delete 3 for me" }));
    await waitFor(() => {
      expect(screen.getAllByTestId("deleted-message-row")).toHaveLength(3);
    });
    expect(screen.queryByText("mine one")).not.toBeInTheDocument();
    expect(screen.queryByText("mine two")).not.toBeInTheDocument();
    expect(screen.queryByText("theirs")).not.toBeInTheDocument();
  });
});
