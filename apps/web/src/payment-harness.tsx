import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PaymentBubble } from "./components/PaymentBubble.js";
import { WalletNotRespondingPanel } from "./components/WalletNotRespondingPanel.js";
import { RuntimeProvider } from "./components/RuntimeProvider.js";
import { createLiveRuntime } from "./adapters/runtime.js";
import type { ChatBubble } from "./lib/chat-service.js";
import "./styles/tokens.css";
import "./styles/app.css";

function sample(status: ChatBubble["paymentStatus"], extra: Partial<ChatBubble> = {}): ChatBubble {
  return {
    from: "0.0.1001",
    amount: "12.5",
    paymentFrom: "0.0.1001",
    paymentTo: "0.0.2002",
    paymentNetwork: "mainnet",
    paymentStatus: status,
    transactionId: "0.0.1001@1700000000.123456789",
    hashscanUrl: "https://hashscan.io/mainnet/transaction/0.0.1001@1700000000.123456789",
    ...extra,
  };
}

function Harness() {
  return (
    <main style={{ padding: 24, display: "grid", gap: 16, background: "var(--canvas)", minHeight: "100vh" }}>
      <h1>Payment states</h1>
      <section data-shot="pending">
        <PaymentBubble message={sample("pending")} mine />
      </section>
      <section data-shot="confirmed">
        <PaymentBubble message={sample("confirmed")} mine />
      </section>
      <section data-shot="failed">
        <PaymentBubble
          message={sample("failed", { paymentError: "Insufficient HBAR balance for this payment." })}
          mine
          onRetry={() => undefined}
          onDismiss={() => undefined}
        />
      </section>
      <section data-shot="unverified">
        <PaymentBubble
          message={sample("unverified", { paymentError: "Mirror transfers do not match the claimed amount." })}
          mine={false}
        />
      </section>
      <section data-shot="rejected">
        <PaymentBubble
          message={sample("rejected", { paymentError: "The payment was rejected in the wallet." })}
          mine
          onRetry={() => undefined}
          onDismiss={() => undefined}
        />
      </section>
      <section data-shot="wallet-not-responding">
        <RuntimeProvider runtime={createLiveRuntime()}>
          <WalletNotRespondingPanel onRetry={() => undefined} />
        </RuntimeProvider>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
