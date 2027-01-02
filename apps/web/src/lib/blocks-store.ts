import { useSyncExternalStore } from "react";
import { useSession } from "../state/session.js";
import { parseAccountId } from "./account.js";
import { createMessagingApi, isObject, type MessagingApi } from "./messaging-api.js";

export interface BlocksState {
  accountId: string | null;
  enabled: boolean;
  blocked: ReadonlySet<string>;
}

const EMPTY: BlocksState = { accountId: null, enabled: false, blocked: new Set() };
let state: BlocksState = EMPTY;
let generation = 0;
let api: MessagingApi = createMessagingApi();
const listeners = new Set<() => void>();

function emit(next: BlocksState) {
  state = next;
  for (const l of listeners) l();
}

export function configureBlocks(next: MessagingApi) {
  api = next;
}

export function resetBlocks() {
  generation += 1;
  emit(EMPTY);
}

export function useBlocks(): BlocksState {
  const snap = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
  const account = useSession((s) => s.session?.accountId ?? null);
  if (snap.accountId === account) return snap;
  return account ? (readPersisted(account) ?? EMPTY) : EMPTY;
}

export function isBlockedIn(s: BlocksState, account: string | null | undefined): boolean {
  return Boolean(s.enabled && account && s.blocked.has(account));
}

const STORAGE_PREFIX = "gram-blocks:";

function readPersisted(account: string): BlocksState | null {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + account);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { enabled?: unknown; blocked?: unknown };
    if (typeof parsed.enabled !== "boolean" || !Array.isArray(parsed.blocked)) return null;
    const blocked = parsed.blocked.filter(
      (a): a is string => typeof a === "string" && parseAccountId(a).ok && a !== account,
    );
    return { accountId: account, enabled: parsed.enabled, blocked: new Set(blocked) };
  } catch {
    return null;
  }
}

function writePersisted(next: BlocksState) {
  if (!next.accountId) return;
  try {
    localStorage.setItem(
      STORAGE_PREFIX + next.accountId,
      JSON.stringify({ enabled: next.enabled, blocked: [...next.blocked] }),
    );
  } catch {
    // Storage unavailable: in-memory state still applies for this session.
  }
}

/** Last known state for this account: in memory, else the persisted copy, else empty. */
function current(account: string): BlocksState {
  if (state.accountId === account) return state;
  return readPersisted(account) ?? { ...EMPTY, accountId: account };
}

function commit(next: BlocksState) {
  writePersisted(next);
  emit(next);
}

export async function refreshBlocks(account: string): Promise<void> {
  if (!parseAccountId(account).ok) return;
  const gen = ++generation;
  const stale = () => gen !== generation || useSession.getState().session?.accountId !== account;
  if (state.accountId !== account) emit(current(account));
  if (!api.configured()) return;
  let capability: "on" | "off" | "unknown" = "unknown";
  try {
    const caps = await api.get("", "/v1/capabilities", false);
    if (isObject(caps) && caps.userBlocks === true) capability = "on";
    else if (isObject(caps) && caps.userBlocks === false) capability = "off";
  } catch {
    capability = "unknown";
  }
  if (stale()) return;
  if (capability === "off") {
    commit({ accountId: account, enabled: false, blocked: new Set() });
    return;
  }
  if (capability === "unknown") return;
  const blocked = new Set<string>();
  let cursor: string | null = null;
  try {
    for (let page = 0; page < 20; page += 1) {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}&limit=100` : "?limit=100";
      const res = await api.get(account, "/v1/me/blocks" + query);
      if (!isObject(res) || !Array.isArray(res.blocks)) break;
      for (const row of res.blocks) {
        if (isObject(row) && typeof row.account === "string" && parseAccountId(row.account).ok && row.account !== account) {
          blocked.add(row.account);
        }
      }
      cursor = typeof res.nextCursor === "string" && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
  } catch {
    return;
  }
  if (stale()) return;
  commit({ accountId: account, enabled: true, blocked });
}

export async function setBlocked(account: string, target: string, blocked: boolean): Promise<void> {
  if (!parseAccountId(target).ok || target === account) throw new Error("Enter a native Hedera account ID.");
  if (blocked) await api.send(account, "PUT", `/v1/me/blocks/${target}`, {});
  else await api.send(account, "DELETE", `/v1/me/blocks/${target}`);
  if (useSession.getState().session?.accountId !== account) return;
  const next = new Set(current(account).blocked);
  if (blocked) next.add(target);
  else next.delete(target);
  commit({ accountId: account, enabled: true, blocked: next });
  await refreshBlocks(account);
}

/** Non-hook read for unread/notification counters; empty unless loaded for this account. */
export function blockedAccountsFor(accountId: string): ReadonlySet<string> {
  if (useSession.getState().session?.accountId !== accountId) return new Set();
  const known = current(accountId);
  return known.enabled ? known.blocked : new Set();
}
