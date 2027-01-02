import { formatTinybars } from "./hbar.js";
import { paymentTransactionIdsEqual } from "./payment-ids.js";
import type { ChatBubble } from "./chat-service.js";

type PaymentUiStatus = NonNullable<ChatBubble["paymentStatus"]>;

export type PaymentRequestAction = "request" | "decline" | "cancel" | "paid";
export type PaymentRequestStatus = "open" | "paid" | "declined" | "canceled";

export interface PaymentRequestPayload {
  action: PaymentRequestAction;
  requestId: string;
  tinybars: string;
  transactionId?: string;
}

export interface ResolvedPaymentRequest {
  requestId: string;
  tinybars: string;
  amount: string;
  requester: string;
  status: PaymentRequestStatus;
  transactionId?: string;
  linkedPaymentStatus?: PaymentUiStatus;
}

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const VALID_ACTIONS = new Set<PaymentRequestAction>(["request", "decline", "cancel", "paid"]);

export function parsePaymentRequestPayload(value: unknown): PaymentRequestPayload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.action !== "string" || !VALID_ACTIONS.has(raw.action as PaymentRequestAction)) {
    return undefined;
  }
  if (typeof raw.requestId !== "string" || raw.requestId.trim().length === 0 || raw.requestId.length > 128) {
    return undefined;
  }
  if (typeof raw.tinybars !== "string" || !POSITIVE_INT_RE.test(raw.tinybars)) {
    return undefined;
  }
  const txId =
    typeof raw.transactionId === "string" && raw.transactionId.trim().length > 0 && raw.transactionId.length <= 128
      ? raw.transactionId.trim()
      : undefined;
  return {
    action: raw.action as PaymentRequestAction,
    requestId: raw.requestId.trim(),
    tinybars: raw.tinybars,
    ...(txId ? { transactionId: txId } : {}),
  };
}

export function formatPaymentRequestAmount(tinybars: string): string {
  try {
    return formatTinybars(BigInt(tinybars));
  } catch {
    return "0";
  }
}

/** Human-readable fallback body shown by older clients that ignore paymentRequest metadata. */
export function formatPaymentRequestFallback(payload: PaymentRequestPayload): string {
  const amount = formatPaymentRequestAmount(payload.tinybars);
  switch (payload.action) {
    case "request":
      return `Requested ${amount} ℏ`;
    case "decline":
      return `Declined ${amount} ℏ request`;
    case "cancel":
      return `Canceled ${amount} ℏ request`;
    case "paid":
      return `Paid ${amount} ℏ request`;
  }
}

/**
 * Pure reducer over a DM thread's bubbles:
 * - Resolves each payment request's lifecycle state (open -> paid | declined | canceled).
 * - Hides non-root control updates (decline / cancel / paid) from visible bubbles.
 * - Enforces sender role: only requester can cancel; only recipient can decline or mark paid.
 * - Links resulting payment bubbles by transactionId so a failed/rejected transfer does not mark Paid.
 */
export function resolvePaymentRequests(bubbles: readonly ChatBubble[]): {
  visible: ChatBubble[];
  requests: Map<string, ResolvedPaymentRequest>;
} {
  const requests = new Map<string, ResolvedPaymentRequest>();
  const paymentsByTx: ChatBubble[] = [];

  for (const bubble of bubbles) {
    if (bubble.transactionId && bubble.amount) {
      paymentsByTx.push(bubble);
    }
  }

  const findLinkedPayment = (txId: string | undefined): ChatBubble | undefined => {
    if (!txId) return undefined;
    return paymentsByTx.find(
      (b) => b.transactionId && paymentTransactionIdsEqual(b.transactionId, txId),
    );
  };

  const visible: ChatBubble[] = [];

  for (const bubble of bubbles) {
    const req = bubble.paymentRequest;
    if (!req) {
      visible.push(bubble);
      continue;
    }

    if (req.action === "request") {
      if (!requests.has(req.requestId)) {
        requests.set(req.requestId, {
          requestId: req.requestId,
          tinybars: req.tinybars,
          amount: formatPaymentRequestAmount(req.tinybars),
          requester: bubble.from,
          status: "open",
        });
        visible.push(bubble);
      }
      continue;
    }

    const entry = requests.get(req.requestId);
    if (!entry || entry.status !== "open") {
      continue;
    }

    if (req.action === "cancel") {
      if (bubble.from === entry.requester) {
        entry.status = "canceled";
      }
      continue;
    }

    if (req.action === "decline") {
      if (bubble.from !== entry.requester) {
        entry.status = "declined";
      }
      continue;
    }

    if (req.action === "paid") {
      if (bubble.from !== entry.requester) {
        const linked = findLinkedPayment(req.transactionId);
        if (linked && (linked.paymentStatus === "failed" || linked.paymentStatus === "rejected")) {
          continue;
        }
        entry.status = "paid";
        if (req.transactionId) entry.transactionId = req.transactionId;
        if (linked?.paymentStatus) entry.linkedPaymentStatus = linked.paymentStatus;
      }
    }
  }

  return { visible, requests };
}
