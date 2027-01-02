import { useCallback, useSyncExternalStore } from "react";
import type { ClientSettings } from "@gram/api-client";

import {
  readGramSettings,
  subscribeGramSettings,
  writeGramSettings,
  type GramSettings,
} from "../lib/gram-settings.js";

const cache = new Map<string, { json: string; value: GramSettings }>();

type SettingsPusher = (patch: ClientSettings) => void;
let settingsPusher: SettingsPusher | null = null;

export function setClientSettingsPusher(pusher: SettingsPusher | null): void {
  settingsPusher = pusher;
}

function snapshot(accountId: string | null | undefined): GramSettings {
  const key = accountId ?? "";
  const value = readGramSettings(accountId);
  const json = JSON.stringify(value);
  const cached = cache.get(key);
  if (cached && cached.json === json) return cached.value;
  cache.set(key, { json, value });
  return value;
}

/** Reactive per-account settings. */
export function useGramSettings(accountId: string | null | undefined): {
  settings: GramSettings;
  update: (patch: Partial<GramSettings>) => void;
} {
  const settings = useSyncExternalStore(
    subscribeGramSettings,
    () => snapshot(accountId),
    () => snapshot(accountId),
  );
  const update = useCallback(
    (patch: Partial<GramSettings>) => {
      writeGramSettings(accountId, patch);
      const synced: ClientSettings = {};
      if (typeof patch.enterToSend === "boolean") synced.enterToSend = patch.enterToSend;
      if (typeof patch.messageNotifications === "boolean") synced.messageNotifications = patch.messageNotifications;
      if (typeof patch.groupNotifications === "boolean") synced.groupNotifications = patch.groupNotifications;
      if (patch.uploadQuality === "standard" || patch.uploadQuality === "hd") synced.uploadQuality = patch.uploadQuality;
      if (Object.keys(synced).length > 0) settingsPusher?.(synced);
    },
    [accountId],
  );
  return { settings, update };
}
