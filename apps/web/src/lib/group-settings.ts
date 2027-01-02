import type { AccountId } from "@gram/protocol";
import type { ChatBubble } from "./chat-service.js";
import { fallbackGroupName, isPlaceholderGroupName, type GroupRecord } from "./groups.js";

const GROUP_SETTINGS_KEY = "gram-group-settings";
const GROUP_EVENTS_KEY = "gram-group-system-events";
const MAX_AVATAR_FILE_BYTES = 5 * 1024 * 1024;
/** Target size of the stored avatar data URL (about 30 KB of image data). */
const MAX_AVATAR_DATA_URL_CHARS = 40_000;
/** Hard cap matching the server CHECK constraint (~40 KiB decoded + prefix). */
const MAX_VALID_AVATAR_DATA_URL_CHARS = 55_000;
const VALID_AVATAR_DATA_URL_RE = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

/**
 * Client-side defense-in-depth validation before setting an <img src> or uploading
 * a group avatar. Allows only strict base64 jpeg, png, or webp data URLs within cap.
 */
export function isValidGroupAvatarDataUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_VALID_AVATAR_DATA_URL_CHARS) {
    return false;
  }
  const match = VALID_AVATAR_DATA_URL_RE.exec(value);
  if (!match) return false;
  const b64 = match[1]!;
  return b64.length > 0 && b64.length % 4 === 0;
}

export type GroupSystemEventKind =
  | "group-name"
  | "group-about"
  | "group-avatar-updated"
  | "group-avatar-removed";

export interface GroupSettingsRecord {
  name?: string;
  about?: string;
  avatarDataUrl?: string | null;
  updatedAt?: string;
  updatedBy?: AccountId;
}

export type GroupSettingsStore = Record<string, GroupSettingsRecord>;
type AccountGroupSettingsStore = Record<string, GroupSettingsStore>;
type GroupEventsByGroup = Record<string, ChatBubble[]>;
type AccountGroupEventsStore = Record<string, GroupEventsByGroup>;

function readAllSettings(): AccountGroupSettingsStore {
  try {
    const raw = localStorage.getItem(GROUP_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as AccountGroupSettingsStore;
  } catch {
    return {};
  }
}

export function readGroupSettings(accountId: string): GroupSettingsStore {
  const store = readAllSettings()[accountId];
  if (!store || typeof store !== "object" || Array.isArray(store)) return {};
  return { ...store };
}

export function writeGroupSettings(accountId: string, store: GroupSettingsStore): void {
  const all = readAllSettings();
  all[accountId] = store;
  try {
    localStorage.setItem(GROUP_SETTINGS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota or privacy-mode errors; in-memory state still updates.
  }
}

export function persistGroupSettings(
  accountId: string,
  groupId: string,
  patch: Partial<GroupSettingsRecord>,
): GroupSettingsStore {
  const current = readGroupSettings(accountId);
  const nextRecord: GroupSettingsRecord = {
    ...(current[groupId] ?? {}),
    ...patch,
    updatedAt: new Date().toISOString(),
    updatedBy: accountId as AccountId,
  };
  const next: GroupSettingsStore = { ...current, [groupId]: nextRecord };
  writeGroupSettings(accountId, next);
  return next;
}

/** Replace an existing local display name, preserving the other group settings. */
export function replaceGroupSettingsName(accountId: string, groupId: string, name: string): void {
  const current = readGroupSettings(accountId);
  const existing = current[groupId];
  if (!existing || existing.name === name) return;
  writeGroupSettings(accountId, {
    ...current,
    [groupId]: { ...existing, name },
  });
}

/** Sync a server-authoritative group avatar into local settings (for offline fallback). */
export function replaceGroupSettingsAvatar(
  accountId: string,
  groupId: string,
  avatarDataUrl: string | null,
): void {
  if (avatarDataUrl !== null && !isValidGroupAvatarDataUrl(avatarDataUrl)) return;
  const current = readGroupSettings(accountId);
  const existing = current[groupId];
  if (existing && existing.avatarDataUrl === avatarDataUrl) return;
  if (!existing && avatarDataUrl === null) return;
  writeGroupSettings(accountId, {
    ...current,
    [groupId]: { ...(existing ?? {}), avatarDataUrl },
  });
}

function readAllEvents(): AccountGroupEventsStore {
  try {
    const raw = localStorage.getItem(GROUP_EVENTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as AccountGroupEventsStore;
  } catch {
    return {};
  }
}

export function readGroupSystemEvents(accountId: string, threadKey: string): ChatBubble[] {
  const byGroup = readAllEvents()[accountId];
  if (!byGroup || !Array.isArray(byGroup[threadKey])) return [];
  return byGroup[threadKey] ?? [];
}

export function persistGroupSystemEvent(
  accountId: string,
  threadKey: string,
  eventBubble: ChatBubble,
): void {
  const all = readAllEvents();
  const byGroup = { ...(all[accountId] ?? {}) };
  const existing = byGroup[threadKey] ?? [];
  if (!existing.some((item) => item.id && item.id === eventBubble.id)) {
    byGroup[threadKey] = [...existing, eventBubble];
  }
  all[accountId] = byGroup;
  try {
    localStorage.setItem(GROUP_EVENTS_KEY, JSON.stringify(all));
  } catch {
    // Ignore quota errors.
  }
}

export function isGroupAdmin(group: GroupRecord, accountId: string | undefined): boolean {
  return Boolean(
    accountId &&
      (group.owner === accountId || group.role === "owner" || group.role === "admin"),
  );
}

export function resolveGroupDisplay(
  group: GroupRecord,
  settings?: GroupSettingsRecord,
): { name: string; about: string; avatarDataUrl: string | null } {
  const trimmedName = settings?.name?.trim();
  const baseName = isPlaceholderGroupName(group.name, group.topicId)
    ? fallbackGroupName(group.members, group.owner)
    : group.name;
  const candidateAvatar =
    settings?.avatarDataUrl !== undefined
      ? settings.avatarDataUrl
      : (group.lastServerAvatar ?? null);
  return {
    name: trimmedName ? trimmedName : baseName,
    about: settings?.about?.trim() ?? "",
    avatarDataUrl: isValidGroupAvatarDataUrl(candidateAvatar) ? candidateAvatar : null,
  };
}

export function formatGroupSystemNotice(
  actor: AccountId,
  kind: GroupSystemEventKind,
  value?: string,
): string {
  switch (kind) {
    case "group-name":
      return `${actor} changed the group name to ${value?.trim() || "Untitled group"}`;
    case "group-about":
      return `${actor} updated the group about`;
    case "group-avatar-updated":
      return `${actor} updated the group photo`;
    case "group-avatar-removed":
      return `${actor} removed the group photo`;
  }
}

export function createGroupSystemEventBubble(
  actor: AccountId,
  kind: GroupSystemEventKind,
  value?: string,
): ChatBubble {
  const text = formatGroupSystemNotice(actor, kind, value);
  const nowMs = Date.now();
  const sec = Math.floor(nowMs / 1000);
  const nano = String((nowMs % 1000) * 1_000_000).padStart(9, "0");
  const id =
    typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
      ? `sys-${globalThis.crypto.randomUUID()}`
      : `sys-${nowMs}-${Math.random().toString(16).slice(2)}`;
  return {
    id,
    from: actor,
    text,
    sentAt: new Date(nowMs).toISOString(),
    consensusTimestamp: `${sec}.${nano}`,
    systemEvent: { kind, actor, text },
  };
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read that image file."));
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read that image file."));
    };
    reader.readAsDataURL(file);
  });
}

export async function resizeImageToAvatarDataUrl(file: File, maxDim = 256): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please choose an image file (PNG, JPG, WebP, or GIF).");
  }
  if (file.size > MAX_AVATAR_FILE_BYTES) {
    throw new Error("Group photos must be 5 MB or smaller.");
  }
  const rawDataUrl = await readFileAsDataUrl(file);
  if (typeof document === "undefined" || typeof Image === "undefined") {
    return rawDataUrl;
  }
  try {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return rawDataUrl;
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = globalThis.setTimeout(() => reject(new Error("image decode timeout")), 1500);
      el.onload = () => {
        globalThis.clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        globalThis.clearTimeout(timer);
        reject(new Error("image decode skipped"));
      };
      el.src = rawDataUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) return rawDataUrl;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    canvas.width = targetW;
    canvas.height = targetH;
    ctx.drawImage(img, 0, 0, targetW, targetH);
    // Keep the avatar small enough to send to other members inside group messages.
    for (const quality of [0.86, 0.72, 0.6]) {
      const resized = canvas.toDataURL("image/webp", quality);
      if (resized.startsWith("data:image/") && resized.length <= MAX_AVATAR_DATA_URL_CHARS) {
        return resized;
      }
    }
    const jpeg = canvas.toDataURL("image/jpeg", 0.7);
    if (jpeg.startsWith("data:image/jpeg")) return jpeg;
    const fallback = canvas.toDataURL("image/webp", 0.6);
    return fallback.startsWith("data:image/") ? fallback : rawDataUrl;
  } catch {
    return rawDataUrl;
  }
}
