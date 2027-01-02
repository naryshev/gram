import { importWrappedState } from "@gram/crypto";
import { EMBED_SESSIONS_ENABLED, validateAppSessionLeafExtensions } from "@gram/protocol";
import { nodeTypes, type ClientState } from "ts-mls";
import { indexedDbKeyStore } from "./keystore-idb.js";
import { useSession } from "../state/session.js";

/**
 * App ids from `/ses:<dappId>:<sessionId>` leaves in the MLS tree whose grant extension validates.
 *
 * P160-3: validateAppSessionLeafExtensions checks structure only. It does not verify grant
 * signatures, grant expiry or session revocation. Before EMBED_SESSIONS_ENABLED is turned on,
 * "via <App>" must come only from leaves that passed the D1 admission checks, and must be hidden
 * when the governing grant has expired or the session is revoked or tombstoned.
 */
export function sessionAppsFromState(state: ClientState): string[] {
  const apps = new Set<string>();
  if (!EMBED_SESSIONS_ENABLED) return [];
  for (let i = 0; i < state.ratchetTree.length; i += 2) {
    const node = state.ratchetTree[i];
    if (!node || node.nodeType !== nodeTypes.leaf) continue;
    const identity = node.leaf.credential;
    if (identity.credentialType !== 1 || !("identity" in identity)) continue;
    const checked = validateAppSessionLeafExtensions(
      new TextDecoder().decode(identity.identity),
      Array.isArray(node.leaf.extensions) ? node.leaf.extensions : [],
    );
    if (checked?.kind === "session") apps.add(checked.identity.dappId);
  }
  return [...apps];
}

function readAccountJson<T>(key: string, accountId: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`${key}:${accountId}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function topicFor(account: string, threadKey: string): string | null {
  const threads = readAccountJson<Record<string, unknown>>("gram-threads", account, {});
  const stored = threads && typeof threads === "object" ? threads[threadKey] : undefined;
  if (typeof stored === "string" && stored) return stored;
  if (!threadKey.startsWith("group:")) return null;
  const id = threadKey.slice("group:".length);
  const groups = readAccountJson<unknown>("gram-groups", account, []);
  if (!Array.isArray(groups)) return null;
  const hit = groups.find((g) => g && typeof g === "object" && (g as { id?: unknown }).id === id) as
    | { topicId?: unknown }
    | undefined;
  return typeof hit?.topicId === "string" && hit.topicId ? hit.topicId : null;
}

/**
 * Read-only view of the saved MLS state for a thread (`group:<id>` or DM peer).
 * Never writes; returns [] when there is no saved state or the account changed.
 */
export async function readThreadSessionApps(account: string, threadKey: string): Promise<string[]> {
  if (useSession.getState().session?.accountId !== account) return [];
  const topicId = topicFor(account, threadKey);
  if (!topicId) return [];
  try {
    const state = await importWrappedState(indexedDbKeyStore(`${account}:${topicId}`));
    if (useSession.getState().session?.accountId !== account) return [];
    return sessionAppsFromState(state);
  } catch {
    return [];
  }
}
