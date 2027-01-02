import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useRuntime } from "./RuntimeProvider.js";
import { useTypingIndicators } from "./TypingIndicator.js";
import {
  HbarPaymentStepper,
  type PaymentRecipientInfo,
} from "./HbarPaymentStepper.js";
import { WalletNotRespondingPanel } from "./WalletNotRespondingPanel.js";
import { isWalletNotResponding } from "../adapters/wallet-connect.js";
import { assertAttachmentPlaintextSize } from "../lib/attachments.js";
import { MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";
import { useShell } from "../state/shell.js";
import { useSession } from "../state/session.js";
import { readGramSettings } from "../lib/gram-settings.js";
import { prepareAttachmentForUpload } from "../lib/chat-storage.js";
import { formatPaymentUiError } from "../lib/payment-errors.js";

type ComposerMode = "text" | "pay" | "request";

export interface PendingRequestPayment {
  requestId: string;
  amount: string;
  tinybars: string;
}

export function MessageComposer({
  conversationId,
  typingThreadKey,
  inputAriaLabel,
  disabled,
  allowPayment,
  paymentDisabledHint,
  paymentRecipient,
  balanceTinybars,
  pendingRequestPay,
  onClearPendingRequestPay,
  onSendText,
  onSendAttachment,
  onSendPayment,
  onSendPaymentRequest,
}: {
  conversationId: string;
  typingThreadKey?: string;
  placeholder: string;
  inputAriaLabel: string;
  disabled?: boolean;
  allowPayment: boolean;
  paymentDisabledHint?: string;
  paymentRecipient?: PaymentRecipientInfo;
  pendingRequestPay?: PendingRequestPayment | null;
  onClearPendingRequestPay?: () => void;
  balanceTinybars: bigint | null;
  onSendText: (text: string) => Promise<void>;
  onSendAttachment: (file: File, onProgress?: (ratio: number) => void) => Promise<void>;
  onSendPayment?: (raw: string) => Promise<void>;
  onSendPaymentRequest?: (raw: string) => Promise<void>;
}) {
  const runtime = useRuntime();
  const typing = useTypingIndicators();
  const typingKey = typingThreadKey ?? conversationId;
  useEffect(() => {
    return () => {
      typing?.stop(typingKey);
    };
  }, [typing, typingKey]);
  const paymentPeer = useShell((state) => state.paymentPeer);
  const clearPayment = useShell((state) => state.clearPayment);
  const [draft, setDraft] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [mode, setMode] = useState<ComposerMode>("text");
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [walletDead, setWalletDead] = useState(false);
  const lastPayRaw = useRef("");
  const [progress, setProgress] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const plusBtnRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const conversationRef = useRef(conversationId);
  const sendLockRef = useRef(false);
  const menuId = useId();
  conversationRef.current = conversationId;

  useEffect(() => {
    if (!menuOpen) return;
    const first = wrapRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])');
    first?.focus();
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setMenuOpen(false);
        plusBtnRef.current?.focus();
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (paymentPeer && paymentPeer === conversationId && allowPayment) {
      setMode("pay");
      clearPayment();
    }
  }, [allowPayment, clearPayment, conversationId, paymentPeer]);

  useEffect(() => {
    if (allowPayment && pendingRequestPay) {
      setMode("pay");
      setMenuOpen(false);
    }
  }, [allowPayment, pendingRequestPay]);

  function stillOnConversation(startedFor: string): boolean {
    return mountedRef.current && conversationRef.current === startedFor;
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = [
      ...(wrapRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? []),
    ];
    if (items.length === 0) return;
    const index = items.findIndex((item) => item === document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length]?.focus();
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    }
  }

  async function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || disabled || busy || sendLockRef.current) return;
    typing?.stop(typingKey);
    const startedFor = conversationRef.current;
    sendLockRef.current = true;
    setBusy(true);
    setError(false);
    try {
      await onSendText(text);
      if (!stillOnConversation(startedFor)) return;
      setDraft("");
      setStatus("");
    } catch (cause) {
      if (!stillOnConversation(startedFor)) return;
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Message was not submitted.");
    } finally {
      sendLockRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  async function sendFile(file: File) {
    const startedFor = conversationRef.current;
    setError(false);
    try {
      file = await prepareAttachmentForUpload(file, useSession.getState().session?.accountId);
      assertAttachmentPlaintextSize(file.size);
      if (!runtime.chat.blobStoreConfigured()) {
        setError(true);
        setStatus(MISSING_BLOB_STORE_NOTICE);
        return;
      }
      if (!stillOnConversation(startedFor)) return;
      setBusy(true);
      setProgress(0);
      setStatus("Encrypting and uploading…");
      await onSendAttachment(file, (ratio) => {
        if (stillOnConversation(startedFor)) setProgress(ratio);
      });
      if (!stillOnConversation(startedFor)) return;
      setProgress(1);
      setStatus("Attachment sent.");
    } catch (cause) {
      if (!stillOnConversation(startedFor)) return;
      setError(true);
      setProgress(null);
      setStatus(cause instanceof Error ? cause.message : "Attachment was not sent.");
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <div className="composer" ref={wrapRef}>
      {walletDead ? (
        <WalletNotRespondingPanel
          onRetry={async () => {
            setWalletDead(false);
            setBusy(true);
            try {
              await runtime.chat.resumePendingPayments?.();
              setMode("text");
              setStatus("Still confirming this payment. Gram will keep checking the same transaction.");
            } catch (cause) {
              setError(true);
              setStatus(cause instanceof Error ? cause.message : "HBAR transfer was not completed.");
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}

      {mode === "pay" && allowPayment && onSendPayment ? (
        <HbarPaymentStepper
          mode="send"
          recipient={paymentRecipient}
          initialAmount={pendingRequestPay?.amount ?? ""}
          lockedAmount={Boolean(pendingRequestPay)}
          busy={busy || Boolean(disabled)}
          balanceTinybars={balanceTinybars}
          onCancel={() => {
            onClearPendingRequestPay?.();
            setMode("text");
          }}
          onSend={async (raw) => {
            const startedFor = conversationRef.current;
            lastPayRaw.current = raw;
            setBusy(true);
            setWalletDead(false);
            try {
              await onSendPayment(raw);
              if (!stillOnConversation(startedFor)) return;
              onClearPendingRequestPay?.();
              setMode("text");
            } catch (cause) {
              if (!stillOnConversation(startedFor)) return;
              if (isWalletNotResponding(cause) || /Wallet not responding/i.test(cause instanceof Error ? cause.message : "")) {
                setWalletDead(true);
              }
              setError(true);
              setStatus(formatPaymentUiError(cause, "HBAR transfer was not completed."));
            } finally {
              if (mountedRef.current) setBusy(false);
            }
          }}
        />
      ) : null}

      {mode === "request" && allowPayment && onSendPaymentRequest ? (
        <HbarPaymentStepper
          mode="request"
          recipient={paymentRecipient}
          busy={busy || Boolean(disabled)}
          balanceTinybars={balanceTinybars}
          onCancel={() => setMode("text")}
          onSend={async (raw) => {
            const startedFor = conversationRef.current;
            setBusy(true);
            setError(false);
            try {
              await onSendPaymentRequest(raw);
              if (!stillOnConversation(startedFor)) return;
              setMode("text");
            } catch (cause) {
              if (!stillOnConversation(startedFor)) return;
              setError(true);
              setStatus(cause instanceof Error ? cause.message : "Payment request was not sent.");
            } finally {
              if (mountedRef.current) setBusy(false);
            }
          }}
        />
      ) : null}

      {mode === "text" ? (
        <form className="composer-bar" onSubmit={(event) => void sendText(event)}>
          <div className="composer-plus">
            <button
              ref={plusBtnRef}
              className={`composer-icon${menuOpen ? " is-open" : ""}`}
              type="button"
              aria-label="Composer actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              disabled={disabled || busy}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <PlusIcon />
            </button>
            {menuOpen ? (
              <div
                id={menuId}
                className="composer-menu"
                role="menu"
                aria-label="Composer actions"
                onKeyDown={onMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    fileRef.current?.click();
                  }}
                >
                  <span className="composer-menu-icon" aria-hidden="true">
                    <PaperclipIcon />
                  </span>
                  <span className="composer-menu-label">Attach files</span>
                </button>
                {allowPayment ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        onClearPendingRequestPay?.();
                        setMode("pay");
                      }}
                    >
                      <span className="composer-menu-icon is-pay" aria-hidden="true">
                        <HbarIcon />
                      </span>
                      <span className="composer-menu-label">Send payment</span>
                    </button>
                    {onSendPaymentRequest ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setMenuOpen(false);
                          onClearPendingRequestPay?.();
                          setMode("request");
                        }}
                      >
                        <span className="composer-menu-icon is-pay" aria-hidden="true">
                          <HbarIcon />
                        </span>
                        <span className="composer-menu-label">Request payment</span>
                      </button>
                    ) : null}
                  </>
                ) : paymentDisabledHint ? (
                  <div className="composer-menu-disabled" aria-disabled="true">
                    <span className="composer-menu-icon is-pay" aria-hidden="true">
                      <HbarIcon />
                    </span>
                    <span className="composer-menu-label">
                      Send payment
                      <small>{paymentDisabledHint}</small>
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          <input
            ref={fileRef}
            className="composer-file"
            type="file"
            aria-label="Attach encrypted file"
            disabled={disabled || busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void sendFile(file);
            }}
          />
          <input
            className="composer-input"
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              if (!window.matchMedia("(min-width: 768px)").matches) return;
              if (!readGramSettings(useSession.getState().session?.accountId).enterToSend) event.preventDefault();
            }}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              typing?.input(typingKey, event.target.value);
            }}
            onBlur={() => typing?.stop(typingKey)}
            maxLength={280}
            autoComplete="off"
            aria-label={inputAriaLabel}
            placeholder="Beta — unaudited. Don't use for sensitive information."
            disabled={disabled || busy}
          />
          <button
            className="composer-send"
            type="submit"
            aria-label="Send message"
            disabled={disabled || busy || draft.trim().length === 0}
          >
            <SendArrowIcon />
          </button>
        </form>
      ) : null}

      {progress !== null ? (
        <progress max={1} value={progress} aria-label="Attachment upload progress" />
      ) : null}
      {status ? (
        <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
          {status}
        </p>
      ) : null}
    </div>
  );
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        d="M10 4.2v11.6M4.2 10h11.6"
      />
    </svg>
  );
}

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        fill="currentColor"
        d="M16.5 6.5v9.25a4.75 4.75 0 0 1-9.5 0V5.5a3.25 3.25 0 0 1 6.5 0v9.25a1.75 1.75 0 0 1-3.5 0V7.5h1.8v7.25a.05.05 0 0 0 .1 0V5.5a1.45 1.45 0 0 0-2.9 0v10.25a2.95 2.95 0 0 0 5.9 0V6.5h1.6Z"
      />
    </svg>
  );
}

function HbarIcon() {
  return <span className="hbar-icon">ℏ</span>;
}

function SendArrowIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 4.5 5.6 10.9l1.5 1.5 3.8-3.8V19.5h2.2V8.6l3.8 3.8 1.5-1.5L12 4.5Z"
      />
    </svg>
  );
}
