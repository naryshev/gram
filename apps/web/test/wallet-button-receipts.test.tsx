import { readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { MessageRow } from "../src/components/MessageRow.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import type { ChatBubble } from "../src/lib/chat-service.js";
import { setReadReceiptsEnabledForTest } from "../src/lib/read-receipts.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

const own: ChatBubble = {
  id: "own",
  from: "0.0.1234",
  text: "Mine",
  sentAt: "2026-12-04T21:01:00.000Z",
  delivered: true,
};

beforeEach(() => {
  useSession.getState().reset();
  useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
  setReadReceiptsEnabledForTest(true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("null", { status: 404 })),
  );
});

afterEach(() => {
  setReadReceiptsEnabledForTest(null);
  vi.unstubAllGlobals();
});

function setup(message: ChatBubble, mine = true, threadKey = "0.0.5678") {
  return render(
    <RuntimeProvider runtime={composerRuntime()}>
      <div className="log">
        <MessageRow threadKey={threadKey} message={message} mine={mine}>
          <div className="bubble">{message.text}</div>
        </MessageRow>
      </div>
    </RuntimeProvider>,
  ).container;
}

describe("wallet button and message receipts", () => {
  it.each([
    ["0.0.5678", false, "receipt-delivered"],
    ["0.0.5678", true, "receipt-seen"],
    ["group:test", false, "receipt-delivered"],
    ["server:test", false, "receipt-delivered"],
  ])("renders own ticks outside the bubble in %s without a bubble time", (thread, seen, id) => {
    const container = setup({ ...own, seenBy: seen ? ["0.0.5678"] : [] }, true, thread as string);
    const tick = screen.getByTestId(id as string);
    const bubble = container.querySelector(".message-bubble-wrap")!;
    expect(tick.previousElementSibling).toBe(bubble);
    expect(tick.parentElement).toHaveClass("message-row-body");
    expect(bubble.contains(tick)).toBe(false);
    expect(tick.closest(".message-meta-line")).toBeNull();
    expect(container.querySelector(".message-meta-line")).toBeNull();
    expect(container.querySelector("time")).toBeNull();
    expect(container.textContent).not.toMatch(/\d{1,2}:\d{2}/);
  });

  it("does not render ticks for incoming messages", () => {
    const container = setup(
      { ...own, from: "0.0.5678", seenBy: ["0.0.5678"], editedAt: own.sentAt },
      false,
    );
    expect(container.querySelector(".message-receipt")).toBeNull();
    expect(container.querySelector("time")).toBeNull();
  });

  it("keeps pending and failed states", () => {
    const pending = setup({ ...own, pending: true });
    expect(screen.getByLabelText("Pending delivery")).toBeInTheDocument();
    expect(pending.querySelector(".message-receipt")).toBeNull();
    const failed = setup({ ...own, id: "failed", sendFailed: true });
    expect(failed.querySelector('[data-testid="message-send-failed"]')).not.toBeNull();
    expect(failed.querySelector(".message-receipt")).toBeNull();
  });

  it.each([false, true])(
    "styles Add another wallet with the shared button tokens (mobile: %s)",
    async (mobile) => {
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: mobile && query.includes("max-width: 767px"),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }));
      renderApp("/chats", composerRuntime());
      const user = userEvent.setup();
      if (mobile) {
        await user.click(await screen.findByRole("button", { name: "More options" }));
      } else {
        const chips = await screen.findAllByTestId("header-auth-status");
        const chip = chips.find((el) => el.closest(".desktop-account-menu"))!;
        await user.click(chip);
      }
      const button = await screen.findByRole("button", { name: "Add another wallet" });
      expect(button).toHaveClass("ghost", "account-switcher-add");
      expect(button).not.toHaveClass("mobile-more-item");
      expect(button.querySelector('svg.gram-icon path[d="M12 5v14M5 12h14"]')).not.toBeNull();
      expect(button.textContent).toBe(" Add another wallet");

      const css = readFileSync("src/styles/app.css", "utf8");
      const rule = css.match(/\.account-switcher \.account-switcher-add\s*\{([^}]*)\}/)?.[1];
      expect(rule).toContain("font: inherit;");
      expect(rule).toContain("var(--button-height)");
      expect(rule).toContain("var(--button-padding-sm)");
      expect(rule).toContain("var(--button-radius-sm)");
      expect(rule).toContain("border: 0;");
      expect(rule).toContain("background: transparent;");
      expect(css).toMatch(/button,\s*input,\s*select,\s*textarea\s*\{\s*font: inherit;\s*\}/);
    },
  );
});
