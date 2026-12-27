import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRuntime } from "./RuntimeProvider.js";
import { HbarPaymentStepper } from "./HbarPaymentStepper.js";
import { assertAttachmentPlaintextSize } from "../lib/attachments.js";
import { MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";
import { useShell } from "../state/shell.js";

type ComposerMode = "text" | "pay";

export function MessageComposer({
  conversationId,
  placeholder,
  inputAriaLabel,
  disabled,
  allowPayment,
  balanceTinybars,
  onSendText,
  onSendAttachment,
  onSendPayment,
}: {
  conversationId: string;
  placeholder: string;
  inputAriaLabel: string;
  disabled?: boolean;
  allowPayment: boolean;
  balanceTinybars: bigint | null;
  onSendText: (text: string) => Promise<void>;
  onSendAttachment: (file: File, onProgress?: (ratio: number) => void) => Promise<void>;
  onSendPayment?: (raw: string) => Promise<void>;
}) {
  const runtime = useRuntime();
  const paymentPeer = useShell((state) => state.paymentPeer);
  const clearPayment = useShell((state) => state.clearPayment);
  const [draft, setDraft] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [mode, setMode] = useState<ComposerMode>("text");
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const conversationRef = useRef(conversationId);
  const sendLockRef = useRef(false);
  conversationRef.current = conversationId;

  useEffect(() => {
    if (!menuOpen) return;
    const first = wrapRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
    function onPointer(event: PointerEvent) {
      if (!wrapRef.current?.contains(event.target as Node)) setMenuOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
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

  function stillOnConversation(startedFor: string): boolean {
    return mountedRef.current && conversationRef.current === startedFor;
  }

  async function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || disabled || busy || sendLockRef.current) return;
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
      {mode === "pay" && allowPayment && onSendPayment ? (
        <HbarPaymentStepper
          busy={busy || Boolean(disabled)}
          balanceTinybars={balanceTinybars}
          onCancel={() => setMode("text")}
          onSend={async (raw) => {
            const startedFor = conversationRef.current;
            setBusy(true);
            try {
              await onSendPayment(raw);
              if (!stillOnConversation(startedFor)) return;
              setMode("text");
            } catch (cause) {
              if (!stillOnConversation(startedFor)) return;
              setError(true);
              setStatus(
                cause instanceof Error ? cause.message : "HBAR transfer was not completed.",
              );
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
              className="composer-icon"
              type="button"
              aria-label="Composer actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              disabled={disabled || busy}
              onClick={() => setMenuOpen((open) => !open)}
            >
              +
            </button>
            {menuOpen ? (
              <div className="composer-menu" role="menu" aria-label="Composer actions">
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    fileRef.current?.click();
                  }}
                >
                  <PaperclipIcon />
                  Attach files
                </button>
                {allowPayment ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      setMode("pay");
                    }}
                  >
                    <HbarIcon />
                    Send payment
                  </button>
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
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={280}
            autoComplete="off"
            aria-label={inputAriaLabel}
            placeholder={placeholder}
            disabled={disabled || busy}
          />
          <button
            className="composer-send"
            type="submit"
            aria-label="Send message"
            disabled={disabled || busy || !draft.trim()}
          >
            <SendIcon />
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

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path
        fill="currentColor"
        d="M16.5 6.5v9.25a4.75 4.75 0 1 1-9.5 0V6a3.25 3.25 0 0 1 6.5 0v9.25a1.75 1.75 0 1 1-3.5 0V7.5h1.5v7.75a.25.25 0 0 0 .5 0V6a1.75 1.75 0 1 0-3.5 0v9.75a3.25 3.25 0 1 0 6.5 0V6.5h1.5Z"
      />
    </svg>
  );
}

function HbarIcon() {
  return (
    <span className="hbar-icon" aria-hidden="true">
      ℏ
    </span>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 4.5 6.5 10l1.4 1.4L11 8.3V19h2V8.3l3.1 3.1L17.5 10 12 4.5Z"
      />
    </svg>
  );
}
