import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatTinybars, parseHbarToTinybars } from "../lib/hbar.js";

export type PaymentSheetMode = "send" | "request";

export interface PaymentRecipientInfo {
  accountId: string;
  name?: string;
  avatarText?: string;
  avatarUrl?: string;
}

function validateAmount(
  raw: string,
  mode: PaymentSheetMode,
  balanceTinybars: bigint | null,
): { ok: true; tinybars: bigint } | { ok: false; message: string; empty: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: "Enter an amount greater than 0.", empty: true };
  }
  const parsed = parseHbarToTinybars(trimmed);
  if (!parsed.ok) {
    return { ok: false, message: parsed.message, empty: false };
  }
  if (mode === "send" && balanceTinybars !== null && parsed.tinybars > balanceTinybars) {
    return { ok: false, message: "That amount is more than the wallet balance.", empty: false };
  }
  return { ok: true, tinybars: parsed.tinybars };
}

export function HbarPaymentStepper({
  mode = "send",
  recipient,
  busy,
  balanceTinybars,
  initialAmount = "",
  lockedAmount = false,
  onSend,
  onCancel,
}: {
  mode?: PaymentSheetMode;
  recipient?: PaymentRecipientInfo;
  busy: boolean;
  balanceTinybars: bigint | null;
  initialAmount?: string;
  lockedAmount?: boolean;
  onSend: (raw: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [raw, setRaw] = useState(initialAmount);
  const [interacted, setInteracted] = useState(Boolean(initialAmount));
  const sendLockRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputId = useId();
  const hintId = useId();
  const balanceId = useId();

  useEffect(() => {
    setRaw(initialAmount);
    setInteracted(Boolean(initialAmount));
  }, [initialAmount, mode, lockedAmount]);

  useEffect(() => {
    if (!lockedAmount) {
      inputRef.current?.focus();
    }
  }, [lockedAmount, mode]);

  const validation = useMemo(
    () => validateAmount(raw, mode, balanceTinybars),
    [raw, mode, balanceTinybars],
  );

  const showError = !validation.ok && interacted && !validation.empty;
  const submitDisabled = busy || !validation.ok;

  const isRequest = mode === "request";
  const dialogLabel = isRequest ? "Request HBAR payment" : "Send HBAR payment";
  const primaryLabel = busy
    ? isRequest
      ? "Requesting…"
      : "Sending…"
    : isRequest
      ? "Request"
      : "Send";

  const recipientName = recipient?.name && recipient.name !== recipient.accountId ? recipient.name : null;
  const avatarFallback =
    recipient?.avatarText?.slice(0, 1).toUpperCase() ||
    (recipientName ?? recipient?.accountId ?? "?").slice(0, 1).toUpperCase();

  async function submit() {
    if (sendLockRef.current || busy) return;
    setInteracted(true);
    if (!validation.ok) return;
    sendLockRef.current = true;
    try {
      await onSend(raw.trim());
    } finally {
      sendLockRef.current = false;
    }
  }

  return (
    <form
      className="pay-sheet"
      role="dialog"
      aria-label={dialogLabel}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {recipient ? (
        <div className="pay-sheet-recipient">
          <div className="avatar pay-sheet-avatar" aria-hidden="true">
            {recipient.avatarUrl ? (
              <img src={recipient.avatarUrl} alt="" />
            ) : (
              avatarFallback
            )}
          </div>
          <div className="pay-sheet-recipient-copy">
            <h2 className="pay-sheet-heading">
              {isRequest ? "Request from" : "Send to"} {recipientName ?? recipient.accountId}
            </h2>
            {recipientName ? (
              <span className="pay-sheet-recipient-id">{recipient.accountId}</span>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="pay-sheet-amount-wrap">
        <label className="sr-only" htmlFor={inputId}>
          {isRequest ? "Request HBAR amount" : "HBAR amount"}
        </label>
        <div className={`pay-amount-field${showError ? " is-invalid" : ""}${lockedAmount ? " is-locked" : ""}`}>
          <span className="pay-amount-sizer" data-value={raw || "0"}>
            <input
              ref={inputRef}
              id={inputId}
              className="pay-amount-input"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              autoFocus={!lockedAmount}
              readOnly={lockedAmount}
              placeholder="0"
              value={raw}
              aria-label={isRequest ? "Request HBAR amount" : "HBAR amount"}
              aria-invalid={showError ? "true" : undefined}
              aria-describedby={
                [balanceTinybars !== null && !isRequest ? balanceId : "", showError ? hintId : ""]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              onChange={(event) => {
                if (lockedAmount) return;
                setRaw(event.target.value);
                setInteracted(true);
              }}
              onBlur={() => {
                if (raw.trim().length > 0) setInteracted(true);
              }}
            />
          </span>
          <span className="pay-amount-unit" aria-hidden="true">
            ℏ
          </span>
        </div>

        {!isRequest && balanceTinybars !== null ? (
          <p id={balanceId} className="pay-sheet-balance">
            Available: {formatTinybars(balanceTinybars)} ℏ
          </p>
        ) : isRequest ? (
          <p className="pay-sheet-balance">
            {recipientName ?? recipient?.accountId ?? "Recipient"} can pay in one tap
          </p>
        ) : null}

        {showError ? (
          <p id={hintId} className="pay-sheet-hint" role="alert">
            {validation.message}
          </p>
        ) : null}
      </div>

      <div className="pay-actions">
        <button
          className="ghost pay-cancel-btn"
          type="button"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          className="btn pay-send-btn"
          type="submit"
          disabled={submitDisabled}
        >
          {primaryLabel}
        </button>
      </div>
    </form>
  );
}
