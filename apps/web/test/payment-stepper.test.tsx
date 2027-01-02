import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";

function renderApp(runtime = composerRuntime()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chats/0.0.5678"]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function openPayment(user: ReturnType<typeof userEvent.setup>, item = /send payment/i) {
  await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
  await user.click(screen.getByRole("button", { name: /composer actions/i }));
  await user.click(screen.getByRole("menuitem", { name: item }));
}

describe("iMessage-style HBAR payment amount sheet", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("C1: renders recipient, decimal input, balance, and EXACTLY 2 buttons (Send and Cancel)", async () => {
    const user = userEvent.setup();
    renderApp(composerRuntime({ tinybars: 500_000_000n }));
    await openPayment(user);

    const dialog = screen.getByRole("dialog", { name: "Send HBAR payment" });
    const buttons = within(dialog).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Cancel", "Send"]);

    expect(within(dialog).queryByRole("button", { name: /show keypad/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /decrease amount/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /increase amount/i })).not.toBeInTheDocument();

    const input = within(dialog).getByLabelText("HBAR amount");
    expect(input).toHaveAttribute("inputmode", "decimal");
    expect(input).toHaveFocus();
    expect(within(dialog).getByRole("heading", { name: "Send to 0.0.5678" })).toBeInTheDocument();
    expect(within(dialog).getByText("Available: 5 ℏ")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("validates >0, <= balance, and <=8 decimals, disabling Send with an inline hint", async () => {
    const user = userEvent.setup();
    const sendHbar = vi.fn(async (_peer: string, tinybars: bigint) => ({
      transactionId: "0.0.1@1.0",
      tinybars,
    }));
    renderApp(composerRuntime({ tinybars: 200_000_000n, sendHbar }));
    await openPayment(user);

    const dialog = screen.getByRole("dialog", { name: "Send HBAR payment" });
    const input = within(dialog).getByLabelText("HBAR amount");
    const sendBtn = within(dialog).getByRole("button", { name: "Send" });

    await user.type(input, "1.000000001");
    expect(sendBtn).toBeDisabled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/8 decimal/);

    await user.clear(input);
    await user.type(input, "0");
    expect(sendBtn).toBeDisabled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/greater than zero/);

    await user.clear(input);
    await user.type(input, "3");
    expect(sendBtn).toBeDisabled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent(/more than the wallet balance/);
    expect(sendHbar).not.toHaveBeenCalled();
  });

  it("C2: sends a valid tinybar amount via the existing sendHbar path and can cancel", async () => {
    const user = userEvent.setup();
    const sendHbar = vi.fn(async (_peer: string, tinybars: bigint) => ({
      transactionId: "0.0.1@1.0",
      tinybars,
    }));
    renderApp(composerRuntime({ tinybars: 500_000_000n, sendHbar }));
    await openPayment(user);

    const dialog = screen.getByRole("dialog", { name: "Send HBAR payment" });
    await user.type(within(dialog).getByLabelText("HBAR amount"), "2.5");
    await user.click(within(dialog).getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(sendHbar).toHaveBeenCalledWith("0.0.5678", 250_000_000n);
    });

    await openPayment(user);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Send HBAR payment" })).not.toBeInTheDocument();
  });

  it("opens Request HBAR payment with exactly 2 buttons (Cancel and Request)", async () => {
    const user = userEvent.setup();
    renderApp(composerRuntime({ tinybars: 100_000_000n }));
    await openPayment(user, /request payment/i);

    const dialog = screen.getByRole("dialog", { name: "Request HBAR payment" });
    const buttons = within(dialog).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Cancel", "Request"]);

    // Requesting more than own balance is valid since the other party pays
    await user.type(within(dialog).getByLabelText("Request HBAR amount"), "25");
    expect(within(dialog).getByRole("button", { name: "Request" })).toBeEnabled();
  });
});
