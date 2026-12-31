import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { DevicesPanel, describeDevice } from "../src/components/DevicesPanel.js";
import { MessageRow } from "../src/components/MessageRow.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import type { ChatBubble } from "../src/lib/chat-service.js";
import type { DeviceRow } from "../src/lib/devices.js";
import {
  formatFullMessageTime,
  formatGroupTime,
  groupTimestampAt,
} from "../src/lib/message-time.js";
import { clearReplyQuote } from "../src/lib/reply-quote.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const own: ChatBubble = {
  id: "own",
  from: "0.0.1234",
  text: "Mine",
  sentAt: "2026-12-04T21:01:00.000Z",
};
const incoming: ChatBubble = {
  id: "incoming",
  from: "0.0.5678",
  text: "Theirs",
  sentAt: "2026-12-04T21:02:00.000Z",
};

beforeEach(() => {
  useSession.getState().reset();
  useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("null", { status: 404 })),
  );
});

afterEach(() => {
  clearReplyQuote();
  vi.unstubAllGlobals();
});

function setup(messages: ChatBubble[] = [own, incoming]) {
  const runtime = composerRuntime();
  const actions = {
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onSelectMultiple: vi.fn(),
    onInfo: vi.fn(),
  };
  const toggle = vi.fn();
  useSession.setState({ toggleReaction: toggle });
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <div className="log">
        {messages.map((message) => (
          <MessageRow
            key={message.id}
            threadKey="0.0.5678"
            message={message}
            mine={message.from === "0.0.1234"}
            actions={actions}
          >
            <div className="bubble">{message.text}</div>
          </MessageRow>
        ))}
      </div>
    </RuntimeProvider>,
  );
  const row = (text: string) =>
    screen.getByText(text, { selector: ".bubble" }).closest(".message-row") as HTMLElement;
  return { ...view, actions, toggle, row };
}

describe("compact message actions", () => {
  it("renders the hover row on the inner side and calls reply and reaction handlers", async () => {
    const user = userEvent.setup();
    const { row, toggle } = setup();
    const mine = row("Mine");
    const theirs = row("Theirs");
    for (const name of ["Message actions", "Reply", "Add reaction"]) {
      const button = within(mine).getByRole("button", { name });
      expect(button.querySelector("svg")).not.toBeNull();
      expect(button).not.toHaveAttribute("tabindex", "-1");
      expect(within(theirs).getByRole("button", { name })).toBeInTheDocument();
    }
    expect(mine.querySelector(".message-row-body")!.firstElementChild).toHaveClass(
      "message-actions-wrap",
    );
    expect(theirs.querySelector(".message-row-body")!.lastElementChild).toHaveClass(
      "message-actions-wrap",
    );

    await user.click(within(mine).getByRole("button", { name: "Add reaction" }));
    const picker = await screen.findByRole("dialog", { name: "Add reaction" });
    await user.click(within(picker).getByRole("button", { name: "React with 👍" }));
    expect(toggle).toHaveBeenCalledWith("0.0.5678", own, "👍");

    await user.click(within(theirs).getByRole("button", { name: "Reply" }));
    render(
      <div>
        <form className="composer" />
      </div>,
    );
    await user.click(within(mine).getByRole("button", { name: "Reply" }));
    expect(await screen.findByRole("status", { name: "Replying to message" })).toHaveTextContent(
      "Mine",
    );
  });

  it("shows the full timestamp and offers Unsend and Edit only for own messages", async () => {
    const user = userEvent.setup();
    const { row, actions } = setup();
    await user.click(within(row("Mine")).getByRole("button", { name: "Message actions" }));
    let menu = await screen.findByRole("menu", { name: "Message actions" });
    expect(menu.querySelector(".cmp-header time")).toHaveTextContent(
      formatFullMessageTime(new Date(own.sentAt!)),
    );
    expect(within(menu).queryByRole("menuitem", { name: /Forward|Translate|Pin|Star/ })).toBeNull();
    expect(document.querySelector(".mcm-backdrop")).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: "Unsend" }));
    expect(actions.onDelete).toHaveBeenCalledWith([own]);

    await user.click(within(row("Mine")).getByRole("button", { name: "Message actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(actions.onEdit).toHaveBeenCalledWith(own);

    await user.click(within(row("Mine")).getByRole("button", { name: "Message actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Select" }));
    expect(actions.onSelectMultiple).toHaveBeenCalledWith(own);

    await user.click(within(row("Theirs")).getByRole("button", { name: "Message actions" }));
    menu = await screen.findByRole("menu", { name: "Message actions" });
    expect(within(menu).queryByRole("menuitem", { name: "Unsend" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Edit" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
  });

  it("supports arrow keys and closes on Escape or an outside click", async () => {
    const user = userEvent.setup();
    const { row } = setup();
    const trigger = within(row("Mine")).getByRole("button", { name: "Message actions" });
    await user.click(trigger);
    const menu = await screen.findByRole("menu", { name: "Message actions" });
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(items[items.length - 1]).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu", { name: "Message actions" })).toBeNull();
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    expect(screen.getByRole("menu", { name: "Message actions" })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "Message actions" })).toBeNull();
  });

  it("opens a mobile popover with reactions above the timestamp", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }));
    const { row } = setup();
    const bubble = row("Theirs").querySelector(".message-bubble-wrap") as HTMLElement;
    fireEvent.pointerDown(bubble, { pointerType: "touch", button: 0, clientX: 10, clientY: 10 });
    expect(bubble).toHaveClass("mcm-pressing");
    const dialog = await screen.findByRole("dialog", { name: "Message actions" });
    const reactions = within(dialog).getByRole("group", { name: "Quick reactions" });
    const header = dialog.querySelector(".cmp-header")!;
    expect(
      reactions.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(dialog).getByRole("menuitem", { name: "Reply" })).toBeInTheDocument();
  });
});

describe("message time groups", () => {
  const local = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m);
  const msg = (id: string, date: Date, extra: Partial<ChatBubble> = {}): ChatBubble => ({
    id,
    from: "0.0.1234",
    text: id,
    sentAt: date.toISOString(),
    ...extra,
  });

  it("starts a new group after more than 15 minutes or at a day change", () => {
    const messages = [
      msg("a", local(4, 12, 0)),
      msg("b", local(4, 12, 5)),
      msg("c", local(4, 12, 20)),
      msg("d", local(4, 12, 36)),
      msg("e", local(4, 23, 58)),
      msg("f", local(5, 0, 2)),
    ];
    expect(messages.map((_, i) => groupTimestampAt(messages, i) !== null)).toEqual([
      true,
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  it("formats today, yesterday, weekdays and older dates", () => {
    const now = local(31, 12, 0);
    const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(formatGroupTime(local(31, 9, 1), now)).toBe("Today " + clock(local(31, 9, 1)));
    expect(formatGroupTime(local(30, 9, 1), now)).toBe("Yesterday " + clock(local(30, 9, 1)));
    const weekday = local(28, 9, 1);
    expect(formatGroupTime(weekday, now)).toBe(
      weekday.toLocaleDateString([], { weekday: "long" }) + " " + clock(weekday),
    );
    expect(formatGroupTime(local(4, 21, 1), now)).toBe(formatFullMessageTime(local(4, 21, 1)));
    expect(formatFullMessageTime(local(4, 21, 1))).toContain("2026");
  });

  it("renders group separators in a thread while keeping edited and pending status", async () => {
    const a = msg("first message", local(4, 12, 0), { editedAt: local(4, 12, 1).toISOString() });
    const b = msg("second message", local(4, 12, 2), { pending: true });
    const c = msg("third message", local(4, 13, 0));
    useSession.getState().openThread("0.0.5678");
    for (const m of [a, b, c]) useSession.getState().appendMessage("0.0.5678", m);
    renderApp("/chats/0.0.5678", composerRuntime());
    const log = await screen.findByRole("log", { name: "Messages" });
    await within(log).findByText("third message");
    expect(within(log).getAllByTestId("message-time-separator")).toHaveLength(2);
    expect(within(log).getByText("Messages are end-to-end encrypted")).toBeInTheDocument();
    expect(screen.getByTestId("message-edited-label").textContent).toBe("Edited");
    expect(screen.getByLabelText("Pending delivery")).toBeInTheDocument();
    for (const node of log.querySelectorAll(".message-row")) {
      expect(node.querySelector("time")).toBeNull();
      expect(node.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    }
  });
});

describe("linked devices", () => {
  const device = (overrides: Partial<DeviceRow>): DeviceRow => ({
    deviceId: "device-12345678",
    deviceSigningKeyHex: "secret-key",
    inboxTopic: "inbox",
    linkedAt: "2026-12-04T12:00:00.000Z",
    current: false,
    ...overrides,
  });

  it("formats subtitles only from existing device data", () => {
    expect(
      describeDevice(
        device({ current: true }),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36",
      ),
    ).toEqual({
      icon: "monitor",
      subtitle: "This device · Windows · Chrome · Linked Dec 4, 2026",
    });
    expect(
      describeDevice(device({ deviceLabel: "Safari on iPhone · America/Los_Angeles" })),
    ).toEqual({
      icon: "phone",
      subtitle: "iOS · Safari · Linked Dec 4, 2026",
    });
    expect(describeDevice(device({}))).toEqual({
      icon: "devices",
      subtitle: "Linked Dec 4, 2026",
    });
  });

  it("renders one grouped list, reveals revoke on tap, and keeps the device cap", async () => {
    const user = userEvent.setup();
    const runtime = composerRuntime();
    let devices = Array.from({ length: 5 }, (_, i) =>
      device({
        deviceId: "device-id-" + i,
        deviceLabel: i === 0 ? "LEGION" : i === 1 ? "iPhone 17 Pro" : "Linked computer " + i,
        current: i === 0,
      }),
    );
    runtime.chat.listDevices = async () => devices;
    const revoke = vi.fn(async (id: string) => {
      devices = devices.filter((d) => d.deviceId !== id);
    });
    runtime.chat.revokeDevice = revoke;
    const { container } = render(
      <RuntimeProvider runtime={runtime}>
        <DevicesPanel />
      </RuntimeProvider>,
    );
    await screen.findByText("LEGION");
    expect(screen.getByRole("heading", { name: "Devices" })).toBeInTheDocument();
    expect(container.querySelectorAll(".linked-devices-list")).toHaveLength(1);
    expect(container.querySelectorAll(".linked-devices-list > li")).toHaveLength(5);
    expect(container.textContent).not.toContain("device-id-");
    expect(container.textContent).not.toContain("secret-key");
    expect(container.textContent).not.toContain("Online");
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
    expect(screen.getByText(/This account is at the 5-device cap/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /iPhone 17 Pro/ }));
    await user.click(screen.getByRole("button", { name: "Revoke" }));
    expect(revoke).toHaveBeenCalledWith("device-id-1");
    await waitFor(() => expect(screen.queryByText("iPhone 17 Pro")).toBeNull());
    expect(screen.queryByText(/This account is at the 5-device cap/)).toBeNull();
  });
});
