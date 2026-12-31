/**
 * Per-account Gram settings, persisted in localStorage under
 * `gram-settings:<accountId>`. Only settings that the app actually enforces
 * live here (see SettingsPage).
 */
export type UploadQuality = "standard" | "hd";

export interface GramSettings {
  /** Desktop: pressing Enter in the composer sends the message. */
  enterToSend: boolean;
  /** Show unread badges for direct messages. */
  messageNotifications: boolean;
  /** Show unread badges for groups. */
  groupNotifications: boolean;
  sendReadReceipts: boolean;
  /** Downscale/compress photos before upload (standard) or send originals (hd). */
  uploadQuality: UploadQuality;
}

export const DEFAULT_GRAM_SETTINGS: GramSettings = {
  enterToSend: true,
  messageNotifications: true,
  groupNotifications: true,
  sendReadReceipts: true,
  uploadQuality: "standard",
};

export const GRAM_SETTINGS_PREFIX = "gram-settings:";
const CHANGE_EVENT = "gram-settings-change";
const SIGNED_OUT_ACCOUNT = "signed-out";

export function gramSettingsKey(accountId: string | null | undefined): string {
  return `${GRAM_SETTINGS_PREFIX}${accountId || SIGNED_OUT_ACCOUNT}`;
}

function normalize(raw: unknown): GramSettings {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const bool = (key: keyof GramSettings) =>
    typeof source[key] === "boolean" ? (source[key] as boolean) : (DEFAULT_GRAM_SETTINGS[key] as boolean);
  return {
    enterToSend: bool("enterToSend"),
    messageNotifications: bool("messageNotifications"),
    groupNotifications: bool("groupNotifications"),
    sendReadReceipts: bool("sendReadReceipts"),
    uploadQuality: source.uploadQuality === "hd" ? "hd" : "standard",
  };
}

export function readGramSettings(accountId: string | null | undefined): GramSettings {
  try {
    const raw = localStorage.getItem(gramSettingsKey(accountId));
    if (!raw) return { ...DEFAULT_GRAM_SETTINGS };
    return normalize(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_GRAM_SETTINGS };
  }
}

export function writeGramSettings(
  accountId: string | null | undefined,
  patch: Partial<GramSettings>,
): GramSettings {
  const next = normalize({ ...readGramSettings(accountId), ...patch });
  try {
    localStorage.setItem(gramSettingsKey(accountId), JSON.stringify(next));
  } catch {
    // Ignore quota / privacy-mode errors.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: gramSettingsKey(accountId) }));
  }
  return next;
}

export function subscribeGramSettings(listener: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(GRAM_SETTINGS_PREFIX)) listener();
  };
  window.addEventListener(CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** Whether unread badges should be shown for a thread, per the notification settings. */
export function badgeNotificationsEnabled(accountId: string | null | undefined, threadKey: string): boolean {
  const settings = readGramSettings(accountId);
  return threadKey.startsWith("group:") ? settings.groupNotifications : settings.messageNotifications;
}
