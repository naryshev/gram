import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PaymentBubble } from "../src/components/PaymentBubble.js";
import { WalletNotRespondingPanel } from "../src/components/WalletNotRespondingPanel.js";
import { RuntimeProvider } from "../src/components/RuntimeProvider.js";
import { composerRuntime } from "./composer-runtime.js";
import type { ChatBubble } from "../src/lib/chat-service.js";

function bubble(status: ChatBubble["paymentStatus"], extra: Partial<ChatBubble> = {}): ChatBubble {
  return {
    from: "0.0.100",
    amount: "1",
    paymentFrom: "0.0.100",
    paymentTo: "0.0.200",
    paymentNetwork: "mainnet",
    paymentStatus: status,
    transactionId: "0.0.100@1700000000.123456789",
    hashscanUrl: "https://hashscan.io/mainnet/transaction/0.0.100@1700000000.123456789",
    ...extra,
  };
}

describe("payment bubble states", () => {
  it("renders pending, confirmed, failed, and unverified states", () => {
    const { rerender } = render(<PaymentBubble message={bubble("pending")} mine />);
    expect(screen.getByText("Still confirming")).toBeInTheDocument();
    rerender(<PaymentBubble message={bubble("confirmed")} mine />);
    expect(screen.getByText("1 ℏ sent · Confirmed")).toBeInTheDocument();
    rerender(
      <PaymentBubble
        message={bubble("failed", { paymentError: "INSUFFICIENT_PAYER_BALANCE" })}
        mine
        onRetry={() => undefined}
        onDismiss={() => undefined}
      />,
    );
    expect(screen.getByText("Payment failed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    rerender(<PaymentBubble message={bubble("unverified", { paymentError: "amount mismatch" })} mine={false} />);
    expect(screen.getByText("Unverified payment")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View on HashScan" })).toHaveAttribute(
      "href",
      "https://hashscan.io/mainnet/transaction/0.0.100@1700000000.123456789",
    );
  });

  it("does not render a statusless cached bubble as Confirmed", () => {
    const statusless = bubble("confirmed");
    delete statusless.paymentStatus;
    render(<PaymentBubble message={statusless} mine />);
    expect(screen.getByText("Unverified payment")).toBeInTheDocument();
    expect(screen.queryByText(/Confirmed/)).toBeNull();
  });

  it("shows Sending payment… for the optimistic sender bubble", () => {
    render(<PaymentBubble message={bubble("sending")} mine />);
    expect(screen.getAllByText("Sending payment…").length).toBeGreaterThan(0);
  });
});

describe("wallet not responding state", () => {
  it("offers reopen HashPack, reconnect, and retry", () => {
    render(
      <RuntimeProvider runtime={composerRuntime()}>
        <WalletNotRespondingPanel onRetry={() => undefined} />
      </RuntimeProvider>,
    );
    expect(screen.getByTestId("wallet-not-responding")).toHaveTextContent(
      "Wallet not responding, reopen HashPack",
    );
    expect(screen.getByRole("button", { name: "Open HashPack" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconnect wallet" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
