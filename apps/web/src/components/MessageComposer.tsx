import { useEffect, useRef, useState, type FormEvent } from "react";
import { MAX_BLOB_ATTACHMENT } from "@gram/protocol";
import { useRuntime } from "./RuntimeProvider.js";
import { HbarPaymentStepper } from "./HbarPaymentStepper.js";
import { assertAttachmentPlaintextSize } from "../lib/attachments.js";
import { MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";
import {
  formatRecordingClock,
  microphoneErrorMessage,
  pickAudioMimeType,
  RECORDER_UNSUPPORTED_MESSAGE,
  recorderSupported,
  voiceFileName,
} from "../lib/voice.js";

type ComposerMode = "text" | "pay" | "record";

export function MessageComposer({
  placeholder,
  inputAriaLabel,
  disabled,
  allowPayment,
  balanceTinybars,
  onSendText,
  onSendAttachment,
  onSendPayment,
}: {
  placeholder: string;
  inputAriaLabel: string;
  disabled?: boolean;
  allowPayment: boolean;
  balanceTinybars: bigint | null;
  onSendText: (text: string) => Promise<void>;
  onSendAttachment: (file: File) => Promise<void>;
  onSendPayment?: (raw: string) => Promise<void>;
}) {
  const runtime = useRuntime();
  const [draft, setDraft] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [mode, setMode] = useState<ComposerMode>("text");
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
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
    return () => {
      stopTracks();
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
    };
  }, []);

  function stopTracks() {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }

  function stopTimer() {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  async function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || disabled || busy) return;
    setBusy(true);
    setError(false);
    try {
      await onSendText(text);
      setDraft("");
      setStatus("");
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Message was not submitted.");
    } finally {
      setBusy(false);
    }
  }

  async function sendFile(file: File) {
    setError(false);
    try {
      assertAttachmentPlaintextSize(file.size);
      if (!runtime.chat.blobStoreConfigured()) {
        setError(true);
        setStatus(MISSING_BLOB_STORE_NOTICE);
        return;
      }
      setBusy(true);
      setStatus("Encrypting and uploading…");
      await onSendAttachment(file);
      setStatus("Attachment sent.");
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Attachment was not sent.");
    } finally {
      setBusy(false);
    }
  }

  async function startRecording() {
    setMenuOpen(false);
    setError(false);
    setStatus("");
    if (!recorderSupported()) {
      setError(true);
      setStatus(RECORDER_UNSUPPORTED_MESSAGE);
      return;
    }
    if (!runtime.chat.blobStoreConfigured()) {
      setError(true);
      setStatus(MISSING_BLOB_STORE_NOTICE);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setError(true);
      setStatus("Microphone is unavailable.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mimeType = pickAudioMimeType();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorderRef.current = recorder;
      recorder.start();
      startedAtRef.current = Date.now();
      setElapsedMs(0);
      setMode("record");
      timerRef.current = window.setInterval(() => {
        setElapsedMs(Date.now() - startedAtRef.current);
      }, 250);
    } catch (cause) {
      stopTracks();
      setError(true);
      setStatus(microphoneErrorMessage(cause));
    }
  }

  function cancelRecording() {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    recorderRef.current = null;
    chunksRef.current = [];
    stopTimer();
    stopTracks();
    setMode("text");
    setElapsedMs(0);
  }

  async function stopAndSend() {
    const recorder = recorderRef.current;
    if (!recorder) return;
    const mimeType = recorder.mimeType || pickAudioMimeType() || "audio/webm";
    const blob = await new Promise<Blob>((resolve) => {
      recorder.onstop = () => {
        resolve(new Blob(chunksRef.current, { type: mimeType }));
      };
      if (recorder.state !== "inactive") recorder.stop();
      else resolve(new Blob(chunksRef.current, { type: mimeType }));
    });
    recorderRef.current = null;
    stopTimer();
    stopTracks();
    setMode("text");
    const file = new File([blob], voiceFileName(mimeType), { type: mimeType });
    if (file.size > MAX_BLOB_ATTACHMENT) {
      setError(true);
      setStatus("Attachments must be 8 MB or smaller. This file is over the encrypted attachment cap.");
      return;
    }
    await sendFile(file);
  }

  return (
    <div className="composer" ref={wrapRef}>
      {mode === "pay" && allowPayment && onSendPayment ? (
        <HbarPaymentStepper
          busy={busy || Boolean(disabled)}
          balanceTinybars={balanceTinybars}
          onCancel={() => setMode("text")}
          onSend={async (raw) => {
            setBusy(true);
            try {
              await onSendPayment(raw);
              setMode("text");
            } catch (cause) {
              setError(true);
              setStatus(cause instanceof Error ? cause.message : "HBAR transfer was not completed.");
            } finally {
              setBusy(false);
            }
          }}
        />
      ) : null}

      {mode === "record" ? (
        <div className="composer-bar recording" role="status" aria-label="Recording voice message">
          <span className="record-dot" aria-hidden="true" />
          <span className="record-timer">{formatRecordingClock(elapsedMs)}</span>
          <button className="ghost" type="button" onClick={cancelRecording}>
            Cancel
          </button>
          <button className="btn" type="button" onClick={() => void stopAndSend()}>
            Stop & Send
          </button>
        </div>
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
                <button type="button" role="menuitem" onClick={() => void startRecording()}>
                  <MicIcon />
                  Record voice message
                </button>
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
            className="composer-icon"
            type="button"
            aria-label="Record voice message"
            disabled={disabled || busy}
            onClick={() => void startRecording()}
          >
            <MicIcon />
          </button>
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

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 14a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v5a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z"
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
      <path fill="currentColor" d="M12 4.5 6.5 10l1.4 1.4L11 8.3V19h2V8.3l3.1 3.1L17.5 10 12 4.5Z" />
    </svg>
  );
}
