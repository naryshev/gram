import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { stepHbarTinybars } from "../src/lib/hbar.js";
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

async function openPayment(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
  await user.click(screen.getByRole("button", { name: /composer actions/i }));
  await user.click(screen.getByRole("menuitem", { name: /send payment/i }));
}

describe("HBAR payment stepper math", () => {
  it("steps by exact 1 ℏ tinybars and floors decimals without floats", () => {
    expect(stepHbarTinybars(100_000_000n, 1)).toBe(200_000_000n);
    expect(stepHbarTinybars(200_000_000n, -1)).toBe(100_000_000n);
    expect(stepHbarTinybars(100_000_000n, -1)).toBe(100_000_000n);
    expect(stepHbarTinybars(150_000_000n, -1)).toBe(100_000_000n);
    expect(stepHbarTinybars(150_000_000n, 1)).toBe(250_000_000n);
    expect(stepHbarTinybars(100_000_001n, -1)).toBe(100_000_000n);
  });
});

describe("Apple Cash-style HBAR payment stepper", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("opens from Send payment and steps the Gabarito amount", async () => {
    const user = userEvent.setup();
    renderApp();
    await openPayment(user);
    expect(screen.getByText("1 ℏ")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /increase amount/i }));
    expect(screen.getByText("2 ℏ")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /decrease amount/i }));
    expect(screen.getByText("1 ℏ")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /decrease amount/i }));
    expect(screen.getByText("1 ℏ")).toBeInTheDocument();
  });

  it("toggles the keypad and accepts exact typed amounts", async () => {
    const user = userEvent.setup();
    renderApp();
    await openPayment(user);
    expect(screen.queryByRole("button", { name: "1" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /show keypad/i }));
    expect(screen.getByRole("button", { name: "1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "0" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "." })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "1" }));
    await user.click(screen.getByRole("button", { name: "5" }));
    expect(screen.getByText("15 ℏ")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /hide keypad/i }));
    expect(screen.queryByRole("button", { name: "1" })).not.toBeInTheDocument();
  });

  it("labels the live send action as Send ℏ", async () => {
    const user = userEvent.setup();
    renderApp();
    await openPayment(user);
    expect(screen.getByRole("button", { name: /^send ℏ$/i })).toBeInTheDocument();
  });

  it("rejects >8 decimals, non-positive amounts, and amounts above balance", async () => {
    const user = userEvent.setup();
    const sendHbar = vi.fn(async (_peer: string, tinybars: bigint) => ({
      transactionId: "0.0.1@1.0",
      tinybars,
    }));
    renderApp(composerRuntime({ tinybars: 200_000_000n, sendHbar }));
    await openPayment(user);
    await user.click(screen.getByRole("button", { name: /show keypad/i }));
    const amount = screen.getByLabelText(/custom hbar amount/i);
    await user.clear(amount);
    await user.type(amount, "1.000000001");
    await user.click(screen.getByRole("button", { name: /^send ℏ$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/8 decimal/);
    expect(sendHbar).not.toHaveBeenCalled();

    await user.clear(amount);
    await user.type(amount, "0");
    await user.click(screen.getByRole("button", { name: /^send ℏ$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/greater than zero/);

    await user.clear(amount);
    await user.type(amount, "3");
    await user.click(screen.getByRole("button", { name: /^send ℏ$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/more than the wallet balance/);
    expect(sendHbar).not.toHaveBeenCalled();
  });

  it("sends a valid tinybar amount and can cancel", async () => {
    const user = userEvent.setup();
    const sendHbar = vi.fn(async (_peer: string, tinybars: bigint) => ({
      transactionId: "0.0.1@1.0",
      tinybars,
    }));
    renderApp(composerRuntime({ sendHbar }));
    await openPayment(user);
    await user.click(screen.getByRole("button", { name: /increase amount/i }));
    await user.click(screen.getByRole("button", { name: /^send ℏ$/i }));
    expect(sendHbar).toHaveBeenCalledWith("0.0.5678", 200_000_000n);

    await openPayment(user);
    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(screen.queryByRole("button", { name: /^send ℏ$/i })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Beta — unaudited. Don't use for sensitive information.")).toBeInTheDocument();
  });
});
