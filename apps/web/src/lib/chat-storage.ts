import { readGramSettings } from "./gram-settings.js";

/**
 * Local chat cache accounting for Settings > Storage and data.
 * Message caches live in localStorage, namespaced per account:
 *   gram-bubbles:<account>       Record<threadKey, ChatBubble[]>
 *   gram-self-bubbles:<account>  ChatBubble[] (saved notes)
 */
const BUBBLE_KEY = "gram-bubbles";
const SELF_BUBBLE_KEY = "gram-self-bubbles";

export interface ChatCacheEntry {
  threadKey: string;
  bytes: number;
  messages: number;
}

function byteSize(value: unknown): number {
  const json = JSON.stringify(value) ?? "";
  return new TextEncoder().encode(json).byteLength;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as T;
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function readBubbles(accountId: string): Record<string, unknown[]> {
  const stored = readJson<Record<string, unknown[]>>(`${BUBBLE_KEY}:${accountId}`, {});
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  return stored;
}

export function listChatCaches(accountId: string): ChatCacheEntry[] {
  const entries: ChatCacheEntry[] = [];
  const self = readJson<unknown[]>(`${SELF_BUBBLE_KEY}:${accountId}`, []);
  if (Array.isArray(self) && self.length > 0) {
    entries.push({ threadKey: accountId, bytes: byteSize(self), messages: self.length });
  }
  for (const [threadKey, bubbles] of Object.entries(readBubbles(accountId))) {
    if (!Array.isArray(bubbles) || bubbles.length === 0) continue;
    if (threadKey === accountId && entries.some((entry) => entry.threadKey === accountId)) continue;
    entries.push({ threadKey, bytes: byteSize(bubbles), messages: bubbles.length });
  }
  return entries.sort((a, b) => b.bytes - a.bytes);
}

/** Removes the cached messages of one chat for this account only. Returns true if anything was removed. */
export function clearChatCache(accountId: string, threadKey: string): boolean {
  let removed = false;
  const bubbles = readBubbles(accountId);
  if (threadKey in bubbles) {
    delete bubbles[threadKey];
    removed = true;
    try {
      localStorage.setItem(`${BUBBLE_KEY}:${accountId}`, JSON.stringify(bubbles));
    } catch {
      // Ignore storage errors.
    }
  }
  if (threadKey === accountId) {
    const key = `${SELF_BUBBLE_KEY}:${accountId}`;
    if (localStorage.getItem(key) !== null) {
      localStorage.removeItem(key);
      removed = true;
    }
  }
  return removed;
}

/** Clears cached messages of every chat for this account only. Other accounts and keys are untouched. */
export function clearAllChatCaches(accountId: string): void {
  try {
    localStorage.removeItem(`${BUBBLE_KEY}:${accountId}`);
    localStorage.removeItem(`${SELF_BUBBLE_KEY}:${accountId}`);
  } catch {
    // Ignore storage errors.
  }
}

export interface StorageEstimateSummary {
  usage: number;
  quota: number;
  supported: boolean;
}

export async function estimateStorage(): Promise<StorageEstimateSummary> {
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.estimate) {
      const estimate = await navigator.storage.estimate();
      return { usage: estimate.usage ?? 0, quota: estimate.quota ?? 0, supported: true };
    }
  } catch {
    // Fall through to unsupported.
  }
  return { usage: 0, quota: 0, supported: false };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

const STANDARD_MAX_EDGE = 1600;
const STANDARD_QUALITY = 0.8;

/**
 * Upload quality: "standard" downscales photos to 1600px on the long edge and
 * re-encodes them as JPEG; "hd" sends the original file. Non-image files,
 * GIFs and SVGs are never touched, and the original is kept if compression
 * does not make the file smaller.
 */
export async function prepareAttachmentForUpload(file: File, accountId: string | null | undefined): Promise<File> {
  if (readGramSettings(accountId).uploadQuality === "hd") return file;
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;
  if (typeof document === "undefined" || typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, STANDARD_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", STANDARD_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    const name = file.name.replace(/\.[^.]+$/, "") + ".jpg";
    return new File([blob], name, { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  }
}
