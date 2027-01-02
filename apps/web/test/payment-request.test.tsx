import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { decodeAppMessage, encodeTextMessage } from "../src/lib/app-message.js";
import {
  formatPaymentRequestFallback,
  resolvePaymentRequests,
  type PaymentRequestPayload,
} from "../src/lib/payment-request.js";
import type { ChatBubble } from "../src/lib/chat-service.js";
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

describe("payment request wire format and old-client fallback", () => {
  it("encodes payment requests inside t=text with readable fallback for older clients", () => {
    const payload: PaymentRequestPayload = {
      action: "request",
      requestId: "req-1",
      tinybars: "2500000000",
    };
    const fallback = formatPaymentRequestFallback(payload);
    expect(fallback).toBe("Requested 25 ℏ");

    const bytes = encodeTextMessage(fallback, { id: "req-1", paymentRequest: payload });
    const decoded = decodeAppMessage(bytes);
    expect(decoded).toMatchObject({
      v: 1,
      t: "text",
      id: "req-1",
      body: "Requested 25 ℏ",
      paymentRequest: payload,
    });

    // Simulate an older client that only reads v=1, t=text, body
    const rawJson = JSON.parse(new TextDecoder().decode(bytes).trim()) as {
      v: number;
      t: string;
      body: string;
    };
    expect(rawJson.v).toBe(1);
    expect(rawJson.t).toBe("text");
    expect(rawJson.body).toBe("Requested 25 ℏ");
  });
});

describe("resolvePaymentRequests reducer", () => {
  const baseReq: ChatBubble = {
    id: "req-1",
    from: "0.0.1234",
    text: "Requested 25 ℏ",
    paymentRequest: { action: "request", requestId: "req-1", tinybars: "2500000000" },
  };

  it("links a confirmed payment and marks Paid, hiding control bubbles", () => {
    const bubbles: ChatBubble[] = [
      baseReq,
      {
        id: "pay-1",
        from: "0.0.5678",
        amount: "25",
        tinybars: "2500000000",
        transactionId: "0.0.5678@1700000000.123456789",
        paymentStatus: "confirmed",
      },
      {
        id: "upd-1",
        from: "0.0.5678",
        text: "Paid 25 ℏ request",
        paymentRequest: {
          action: "paid",
          requestId: "req-1",
          tinybars: "2500000000",
          transactionId: "0.0.5678@1700000000.123456789",
        },
      },
    ];
    const resolved = resolvePaymentRequests(bubbles);
    expect(resolved.visible).toHaveLength(2);
    expect(resolved.requests.get("req-1")).toMatchObject({
      status: "paid",
      transactionId: "0.0.5678@1700000000.123456789",
      linkedPaymentStatus: "confirmed",
    });
  });

  it("does not mark Paid if the linked payment failed", () => {
    const bubbles: ChatBubble[] = [
      baseReq,
      {
        id: "pay-1",
        from: "0.0.5678",
        amount: "25",
        tinybars: "2500000000",
        transactionId: "0.0.5678@1700000000.123456789",
        paymentStatus: "failed",
      },
      {
        id: "upd-1",
        from: "0.0.5678",
        text: "Paid 25 ℏ request",
        paymentRequest: {
          action: "paid",
          requestId: "req-1",
          tinybars: "2500000000",
          transactionId: "0.0.5678@1700000000.123456789",
        },
      },
    ];
    const resolved = resolvePaymentRequests(bubbles);
    expect(resolved.requests.get("req-1")?.status).toBe("open");
  });

  it("enforces role authorization for decline and cancel", () => {
    // Requester cannot decline their own request
    const badDecline = resolvePaymentRequests([
      baseReq,
      {
        id: "u1",
        from: "0.0.1234",
        paymentRequest: { action: "decline", requestId: "req-1", tinybars: "2500000000" },
      },
    ]);
    expect(badDecline.requests.get("req-1")?.status).toBe("open");

    // Recipient cannot cancel requester's request
    const badCancel = resolvePaymentRequests([
      baseReq,
      {
        id: "u2",
        from: "0.0.5678",
        paymentRequest: { action: "cancel", requestId: "req-1", tinybars: "2500000000" },
      },
    ]);
    expect(badCancel.requests.get("req-1")?.status).toBe("open");

    // Recipient can decline
    const goodDecline = resolvePaymentRequests([
      baseReq,
      {
        id: "u3",
        from: "0.0.5678",
        paymentRequest: { action: "decline", requestId: "req-1", tinybars: "2500000000" },
      },
    ]);
    expect(goodDecline.requests.get("req-1")?.status).toBe("declined");

    // Requester can cancel
    const goodCancel = resolvePaymentRequests([
      baseReq,
      {
        id: "u4",
        from: "0.0.1234",
        paymentRequest: { action: "cancel", requestId: "req-1", tinybars: "2500000000" },
      },
    ]);
    expect(goodCancel.requests.get("req-1")?.status).toBe("canceled");
  });
});

describe("1:1 payment request UI lifecycle", () => {
  beforeEach(() => {
    useSession.getState().reset();
    useSession.getState().setSession(createMemorySession({ accountId: "0.0.1234" }));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("null", { status: 404 })),
    );
  });

  it("requester can request HBAR and cancel the open request", async () => {
    const user = userEvent.setup();
    renderApp(composerRuntime({ tinybars: 500_000_000n }));

    await screen.findByPlaceholderText("Beta — unaudited. Don't use for sensitive information.");
    await user.click(screen.getByRole("button", { name: /composer actions/i }));
    await user.click(screen.getByRole("menuitem", { name: /request payment/i }));

    const dialog = screen.getByRole("dialog", { name: "Request HBAR payment" });
    await user.type(within(dialog).getByLabelText("Request HBAR amount"), "25");
    await user.click(within(dialog).getByRole("button", { name: "Request" }));

    const card = await screen.findByRole("group", { name: /Payment request for 25 ℏ/i });
    expect(within(card).getByText("Waiting for payment")).toBeInTheDocument();

    await user.click(within(card).getByRole("button", { name: "Cancel request" }));
    await waitFor(() => {
      expect(screen.getByRole("group", { name: /Payment request for 25 ℏ · Canceled/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Cancel request" })).not.toBeInTheDocument();
  });

  it("recipient can decline an incoming payment request", async () => {
    const user = userEvent.setup();
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", {
      id: "req-in-1",
      from: "0.0.5678",
      text: "Requested 15 ℏ",
      paymentRequest: { action: "request", requestId: "req-in-1", tinybars: "1500000000" },
    });

    renderApp(composerRuntime({ tinybars: 5_000_000_000n }));
    const card = await screen.findByRole("group", { name: /Payment request for 15 ℏ/i });
    expect(within(card).getByRole("button", { name: "Pay" })).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Decline" }));

    await waitFor(() => {
      expect(screen.getByRole("group", { name: /Payment request for 15 ℏ · Declined/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Pay" })).not.toBeInTheDocument();
  });

  it("recipient pays an incoming request via locked Send sheet and marks card Paid", async () => {
    const user = userEvent.setup();
    const sendHbar = vi.fn(async (_peer: string, tinybars: bigint) => ({
      transactionId: "0.0.1234@1700000000.123456789",
      tinybars,
    }));
    useSession.getState().openThread("0.0.5678");
    useSession.getState().appendMessage("0.0.5678", {
      id: "req-in-2",
      from: "0.0.5678",
      text: "Requested 25 ℏ",
      paymentRequest: { action: "request", requestId: "req-in-2", tinybars: "2500000000" },
    });

    renderApp(composerRuntime({ tinybars: 5_000_000_000n, sendHbar }));
    const card = await screen.findByRole("group", { name: /Payment request for 25 ℏ/i });
    await user.click(within(card).getByRole("button", { name: "Pay" }));

    const dialog = await screen.findByRole("dialog", { name: "Send HBAR payment" });
    const buttons = within(dialog).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["Cancel", "Send"]);

    const input = within(dialog).getByLabelText("HBAR amount");
    expect(input).toHaveValue("25");
    expect(input).toHaveAttribute("readonly");

    await user.click(within(dialog).getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(sendHbar).toHaveBeenCalledWith("0.0.5678", 2_500_000_000n);
    });
    await waitFor(() => {
      expect(screen.getByRole("group", { name: /Payment request for 25 ℏ · Paid/i })).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: "View on HashScan" })).toHaveAttribute(
      "href",
      "https://hashscan.io/mainnet/transaction/0.0.1234@1700000000.123456789",
    );
  });
});
