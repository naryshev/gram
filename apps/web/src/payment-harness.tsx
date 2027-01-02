import { createRoot } from "react-dom/client";
import "./styles/app.css";
import { PaymentBubble } from "./components/PaymentBubble.js";
import { PaymentRequestBubble } from "./components/PaymentRequestBubble.js";
import { HbarPaymentStepper } from "./components/HbarPaymentStepper.js";
import type { ChatBubble } from "./lib/chat-service.js";

type PaymentUiStatus = NonNullable<ChatBubble["paymentStatus"]>;
import type { ResolvedPaymentRequest } from "./lib/payment-request.js";

function samplePay(
  paymentStatus: PaymentUiStatus,
  extra: Partial<ChatBubble> = {},
): ChatBubble {
  return {
    id: `pay-${paymentStatus}-${Math.random().toString(36).slice(2, 6)}`,
    from: "0.0.100",
    amount: "25",
    tinybars: "2500000000",
    transactionId: "0.0.100@1700000000.123456789",
    paymentFrom: "0.0.100",
    paymentTo: "0.0.200",
    paymentNetwork: "mainnet",
    paymentStatus,
    ...extra,
  };
}

function sampleReq(
  status: ResolvedPaymentRequest["status"],
  extra: Partial<ResolvedPaymentRequest> = {},
): ResolvedPaymentRequest {
  return {
    requestId: `req-${status}`,
    tinybars: "2500000000",
    amount: "25",
    requester: "0.0.100",
    status,
    ...extra,
  };
}

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.dataset.theme = theme;
const view = params.get("view") ?? "all";

const recipient = {
  accountId: "0.0.5678",
  name: "Maya",
  avatarText: "M",
};

function Harness() {
  if (view === "send-sheet") {
    return (
      <main className="app-frame" style={{ padding: 16, maxWidth: 460, margin: "0 auto" }}>
        <HbarPaymentStepper
          mode="send"
          recipient={recipient}
          initialAmount="25"
          busy={false}
          balanceTinybars={142_500_000_000n}
          onSend={async () => undefined}
          onCancel={() => undefined}
        />
      </main>
    );
  }

  if (view === "request-sheet") {
    return (
      <main className="app-frame" style={{ padding: 16, maxWidth: 460, margin: "0 auto" }}>
        <HbarPaymentStepper
          mode="request"
          recipient={recipient}
          initialAmount="25"
          busy={false}
          balanceTinybars={142_500_000_000n}
          onSend={async () => undefined}
          onCancel={() => undefined}
        />
      </main>
    );
  }

  if (view === "recipient-request") {
    return (
      <main className="app-frame" style={{ padding: 16, maxWidth: 540, margin: "0 auto", gap: 14 }}>
        <div className="log" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="thread-time-group" style={{ textAlign: "center", fontSize: 12, color: "var(--muted)" }}>
            Today · 8:15 PM
          </div>
          <PaymentRequestBubble
            request={sampleReq("open", { requester: "0.0.5678", amount: "25" })}
            mine={false}
            onPay={() => undefined}
            onDecline={() => undefined}
          />
          <HbarPaymentStepper
            mode="send"
            recipient={recipient}
            initialAmount="25"
            lockedAmount
            busy={false}
            balanceTinybars={142_500_000_000n}
            onSend={async () => undefined}
            onCancel={() => undefined}
          />
        </div>
      </main>
    );
  }

  return (
    <main className="app-frame" style={{ padding: 16, maxWidth: 560, margin: "0 auto", gap: 14 }}>
      <div className="log" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="thread-time-group" style={{ textAlign: "center", fontSize: 12, color: "var(--muted)" }}>
          Today · 8:10 PM
        </div>
        <PaymentBubble message={samplePay("confirmed", { amount: "25" })} mine />
        <PaymentBubble message={samplePay("confirmed", { from: "0.0.200", amount: "12.5" })} mine={false} />
        <PaymentBubble message={samplePay("pending", { amount: "5" })} mine />
        <PaymentBubble
          message={samplePay("failed", {
            amount: "99",
            paymentError: "INSUFFICIENT_PAYER_BALANCE",
          })}
          mine
          onRetry={() => undefined}
          onDismiss={() => undefined}
        />
        <PaymentRequestBubble
          request={sampleReq("open", { amount: "15" })}
          mine
          onCancel={() => undefined}
        />
        <PaymentRequestBubble
          request={sampleReq("paid", {
            amount: "25",
            transactionId: "0.0.200@1700000000.123456789",
          })}
          mine
        />
        <PaymentRequestBubble
          request={sampleReq("declined", { amount: "40" })}
          mine
        />
        <PaymentRequestBubble
          request={sampleReq("canceled", { amount: "10" })}
          mine
        />
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
