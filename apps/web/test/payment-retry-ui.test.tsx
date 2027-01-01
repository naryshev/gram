import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { composerRuntime } from "./composer-runtime.js";
import { renderApp } from "./render-app.js";

afterEach(() => {
  cleanup();
  useSession.getState().reset();
  vi.unstubAllGlobals();
});

describe("payment error copy", () => {
  it("shows Payment NOT sent when the composer payment fails", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime({
      sendHbar: async () => {
        throw new Error("The payment record was cleared before the wallet request.");
      },
    });
    renderApp("/chats/0.0.5678", runtime);
    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /send payment/i }));
    await user.click(screen.getByRole("button", { name: /^send ℏ$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Payment NOT sent/);
  });

  it("shows a Retry failure instead of swallowing it", async () => {
    const user = userEvent.setup();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    const runtime = composerRuntime();
    runtime.chat.loadThread = async () => [
      {
        id: "failed-pay",
        from: "0.0.1234",
        amount: "1",
        tinybars: "100000000",
        transactionId: "0.0.1234@1700000000.1",
        paymentFrom: "0.0.1234",
        paymentTo: "0.0.5678",
        paymentStatus: "failed",
        paymentError: "Payment failed",
      },
    ];
    runtime.chat.retryPayment = async () => {
      throw new Error("Payment NOT sent. No wallet request was made.");
    };
    renderApp("/chats/0.0.5678", runtime);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("payment-retry-error")).toHaveTextContent(
      "Payment NOT sent. No wallet request was made.",
    );
  });
});
