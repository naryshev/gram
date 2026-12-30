import { useCallback, useSyncExternalStore } from "react";
import {
  readGramSettings,
  subscribeGramSettings,
  writeGramSettings,
  type GramSettings,
} from "../lib/gram-settings.js";

const cache = new Map<string, { json: string; value: GramSettings }>();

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
    },
    [accountId],
  );
  return { settings, update };
}
