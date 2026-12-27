export const MIC_DENIED_MESSAGE = "Microphone permission was denied.";
export const MIC_UNAVAILABLE_MESSAGE = "Microphone is unavailable.";
export const RECORDER_UNSUPPORTED_MESSAGE = "Voice recording is not supported in this browser.";

export function recorderSupported(): boolean {
  return typeof MediaRecorder !== "undefined";
}

export function pickAudioMimeType(): string | undefined {
  if (!recorderSupported()) return undefined;
  if (typeof MediaRecorder.isTypeSupported === "function") {
    if (MediaRecorder.isTypeSupported("audio/webm")) return "audio/webm";
    if (MediaRecorder.isTypeSupported("audio/mp4")) return "audio/mp4";
  }
  return undefined;
}

export function voiceFileName(mime: string): string {
  if (mime.includes("mp4")) return "voice-message.m4a";
  return "voice-message.webm";
}

export function microphoneErrorMessage(cause: unknown): string {
  if (cause instanceof DOMException) {
    if (cause.name === "NotAllowedError" || cause.name === "PermissionDeniedError") {
      return MIC_DENIED_MESSAGE;
    }
    if (
      cause.name === "NotFoundError" ||
      cause.name === "NotReadableError" ||
      cause.name === "OverconstrainedError" ||
      cause.name === "SecurityError"
    ) {
      return MIC_UNAVAILABLE_MESSAGE;
    }
  }
  if (cause instanceof Error && /permission|denied/i.test(cause.message)) {
    return MIC_DENIED_MESSAGE;
  }
  return MIC_UNAVAILABLE_MESSAGE;
}

export function formatRecordingClock(elapsedMs: number): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
