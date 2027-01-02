import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { withPaymentOutcome } from "../src/lib/payment-errors.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

afterEach(() => {
  cleanup();
  useSession.getState().reset();
  vi.unstubAllGlobals();
});

async function openPayment(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
  await user.click(screen.getByRole("button", { name: /composer actions/i }));
  await user.click(screen.getByRole("menuitem", { name: /send payment/i }));
  await user.type(screen.getByLabelText("HBAR amount"), "1");
  await user.click(screen.getByRole("button", { name: /^send$/i }));
}

describe("payment error copy", () => {
  it("shows Payment NOT sent for a pre-wallet composer abort", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp(
      "/chats/0.0.5678",
      composerRuntime({
        sendHbar: async () => {
          throw withPaymentOutcome("The payment record was cleared before the wallet request.", "unsent");
        },
      }),
    );
    await openPayment(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Payment NOT sent/);
    expect(alert).not.toHaveTextContent(/may have been sent/);
  });

  it("does not say Payment NOT sent when the wallet may already have the request", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp(
      "/chats/0.0.5678",
      composerRuntime({
        sendHbar: async () => {
          throw withPaymentOutcome("Wallet not responding, reopen HashPack", "uncertain", {
            paymentFailure: "wallet_not_responding",
          });
        },
      }),
    );
    await openPayment(user);
    expect(await screen.findByText("Payment may have been sent. Checking…")).toBeInTheDocument();
    expect(screen.queryByText(/Payment NOT sent/)).toBeNull();
  });

  it("shows a pre-wallet Retry failure as Payment NOT sent", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    runtime.chat.loadThread = async () => [failedBubble()];
    runtime.chat.retryPayment = async () => {
      throw withPaymentOutcome("Payment NOT sent. No wallet request was made.", "unsent");
    };
    renderApp("/chats/0.0.5678", runtime);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("payment-retry-error")).toHaveTextContent(
      "Payment NOT sent. No wallet request was made.",
    );
  });

  it("defaults an untyped composer error to the checking message", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp(
      "/chats/0.0.5678",
      composerRuntime({
        sendHbar: async () => {
          throw new Error("request failed with status 503");
        },
      }),
    );
    await openPayment(user);
    expect(await screen.findByText("Payment may have been sent. Checking…")).toBeInTheDocument();
    expect(screen.queryByText(/Payment NOT sent/)).toBeNull();
    expect(screen.queryByText(/status 503/)).toBeNull();
  });

  it("shows the payment prompt again when a stale acceptance is rejected", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    let calls = 0;
    renderApp(
      "/chats/0.0.5678",
      composerRuntime({
        sendHbar: async (_peer, _amount, options) => {
          calls += 1;
          if (!options?.confirmResend || calls === 2) {
            throw Object.assign(new Error("An earlier payment may have gone through, send again?"), {
              paymentFailure: "payment_resend_confirm",
              paymentConfirmToken: String(calls),
            });
          }
          return { transactionId: "0.0.1234@1.1", tinybars: 100_000_000n, status: "confirmed" };
        },
      }),
    );
    await openPayment(user);
    expect(await screen.findByRole("heading", { name: "Send again?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /send again/i }));
    expect(await screen.findByRole("heading", { name: "Send again?" })).toBeInTheDocument();
    expect(screen.queryByText(/may have been sent/i)).toBeNull();
    const dialog = screen.getByRole("heading", { name: "Send again?" }).closest("dialog");
    dialog!.close();
    expect(await screen.findByText(/Payment NOT sent/)).toBeInTheDocument();
    expect(screen.queryByText(/may have been sent/i)).toBeNull();
    expect(calls).toBe(2);
  });

  it("shows Payment NOT sent when the payment record cannot be saved", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    renderApp(
      "/chats/0.0.5678",
      composerRuntime({
        sendHbar: async () => {
          throw withPaymentOutcome("Payment NOT sent. The payment record could not be saved.", "unsent");
        },
      }),
    );
    await openPayment(user);
    expect(await screen.findByText(/Payment NOT sent/)).toBeInTheDocument();
    expect(screen.queryByText(/may have been sent/i)).toBeNull();
  });

  it("shows an uncertain Retry failure without saying Payment NOT sent", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    runtime.chat.loadThread = async () => [failedBubble()];
    runtime.chat.retryPayment = async () => {
      throw withPaymentOutcome("Wallet not responding, reopen HashPack", "uncertain", {
        paymentFailure: "wallet_not_responding",
      });
    };
    renderApp("/chats/0.0.5678", runtime);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("payment-retry-error")).toHaveTextContent(
      "Payment may have been sent. Checking…",
    );
    expect(screen.getByTestId("payment-retry-error")).not.toHaveTextContent(/Payment NOT sent/);
  });
});

function failedBubble() {
  return {
    id: "failed-pay",
    from: "0.0.1234",
    amount: "1",
    tinybars: "100000000",
    transactionId: "0.0.1234@1700000000.1",
    paymentFrom: "0.0.1234",
    paymentTo: "0.0.5678",
    paymentStatus: "failed" as const,
    paymentError: "Payment failed",
  };
}
