import { useEffect, useState } from "react";
import { useRuntime } from "./RuntimeProvider.js";
import { type AttachDesc } from "../lib/attachments.js";
import { MISSING_BLOB_STORE_NOTICE } from "../lib/config.js";
import type { ChatBubble } from "../lib/chat-service.js";

function bytesToBlob(bytes: Uint8Array, mime: string): Blob {
  return new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], {
    type: mime,
  });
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
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const isAudio = Boolean(desc?.mime.startsWith("audio/"));

  useEffect(() => {
    if (!desc || !isAudio) return;
    let cancelled = false;
    let url: string | null = null;
    void (async () => {
      if (!runtime.chat.blobStoreConfigured()) {
        setError(true);
        setStatus(MISSING_BLOB_STORE_NOTICE);
        return;
      }
      try {
        const bytes = await runtime.chat.downloadAttachment(desc);
        if (cancelled) return;
        url = URL.createObjectURL(bytesToBlob(bytes, desc.mime));
        setAudioUrl(url);
      } catch (cause) {
        if (!cancelled) {
          setError(true);
          setStatus(cause instanceof Error ? cause.message : "Attachment download failed.");
        }
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [desc, isAudio, runtime.chat]);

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
      const url = URL.createObjectURL(bytesToBlob(bytes, attachment.mime));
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
      {audioUrl ? <audio controls src={audioUrl} aria-label={`Play ${desc.name}`} /> : null}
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
