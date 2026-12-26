import { useState } from "react";
import { MAX_BLOB_ATTACHMENT } from "@gram/protocol";
import { useRuntime } from "./RuntimeProvider.js";
import { assertAttachmentPlaintextSize, type AttachDesc } from "../lib/attachments.js";
import { MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";
import type { ChatBubble } from "../lib/chat-service.js";

export function AttachmentPicker({
  disabled,
  onPicked,
}: {
  disabled: boolean;
  onPicked: (file: File) => Promise<void>;
}) {
  const runtime = useRuntime();
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);

  return (
    <div className="attach-row">
      <label className="ghost file-picker">
        Attach file
        <input
          type="file"
          aria-label="Attach encrypted file"
          disabled={disabled}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            void (async () => {
              setError(false);
              try {
                assertAttachmentPlaintextSize(file.size);
                if (!runtime.chat.blobStoreConfigured()) {
                  setError(true);
                  setStatus(MISSING_BLOB_STORE_NOTICE);
                  return;
                }
                setStatus("Encrypting and uploading…");
                setProgress(0);
                await onPicked(file);
                setProgress(1);
                setStatus("Attachment sent.");
              } catch (cause) {
                setError(true);
                setProgress(null);
                setStatus(cause instanceof Error ? cause.message : "Attachment was not sent.");
              }
            })();
          }}
        />
      </label>
      <span className="note">Encrypted attachments, {Math.round(MAX_BLOB_ATTACHMENT / (1024 * 1024))} MB cap.</span>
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

export function AttachmentBubble({
  message,
  mine,
}: {
  message: ChatBubble;
  mine: boolean;
}) {
  const runtime = useRuntime();
  const desc = message.attachment;
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  if (!desc) return null;

  async function download(attachment: AttachDesc) {
    setError(false);
    if (!runtime.chat.blobStoreConfigured()) {
      setError(true);
      setStatus(MISSING_BLOB_STORE_NOTICE);
      return;
    }
    try {
      setStatus("Downloading…");
      setProgress(0);
      const bytes = await runtime.chat.downloadAttachment(attachment, setProgress);
      const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
        type: attachment.mime,
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = attachment.name;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus("Downloaded and decrypted.");
    } catch (cause) {
      setError(true);
      setStatus(cause instanceof Error ? cause.message : "Attachment download failed.");
    }
  }

  return (
    <div className={`bubble attach${mine ? " me" : ""}`}>
      <strong>{desc.name}</strong>
      <small>
        {desc.mime} · {desc.size} bytes encrypted
      </small>
      <button className="ghost" type="button" onClick={() => void download(desc)}>
        Download
      </button>
      {progress !== null ? <progress max={1} value={progress} aria-label="Attachment download progress" /> : null}
      {status ? (
        <p className={error ? "hint err" : "hint"} role={error ? "alert" : "status"}>
          {status}
        </p>
      ) : null}
    </div>
  );
}
