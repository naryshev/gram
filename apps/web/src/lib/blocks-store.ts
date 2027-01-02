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
  return snap.accountId === account ? snap : EMPTY;
}

export function isBlockedIn(s: BlocksState, account: string | null | undefined): boolean {
  return Boolean(s.enabled && account && s.blocked.has(account));
}

function current(account: string) {
  return state.accountId === account ? state : EMPTY;
}

export async function refreshBlocks(account: string): Promise<void> {
  if (!parseAccountId(account).ok) return;
  const gen = ++generation;
  const stale = () => gen !== generation || useSession.getState().session?.accountId !== account;
  if (!api.configured()) {
    if (!stale()) emit(EMPTY);
    return;
  }
  let enabled = false;
  try {
    const caps = await api.get("", "/v1/capabilities", false);
    enabled = isObject(caps) && caps.userBlocks === true;
  } catch {
    enabled = false;
  }
  if (stale()) return;
  if (!enabled) {
    emit({ accountId: account, enabled: false, blocked: new Set() });
    return;
  }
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
    if (!stale()) emit({ accountId: account, enabled: true, blocked: current(account).blocked });
    return;
  }
  if (stale()) return;
  emit({ accountId: account, enabled: true, blocked });
}

export async function setBlocked(account: string, target: string, blocked: boolean): Promise<void> {
  if (!parseAccountId(target).ok || target === account) throw new Error("Enter a native Hedera account ID.");
  if (blocked) await api.send(account, "PUT", `/v1/me/blocks/${target}`, {});
  else await api.send(account, "DELETE", `/v1/me/blocks/${target}`);
  if (useSession.getState().session?.accountId !== account) return;
  const next = new Set(current(account).blocked);
  if (blocked) next.add(target);
  else next.delete(target);
  emit({ accountId: account, enabled: true, blocked: next });
  await refreshBlocks(account);
}

/** Non-hook read for unread/notification counters; empty unless loaded for this account. */
export function blockedAccountsFor(accountId: string): ReadonlySet<string> {
  if (!state.enabled || state.accountId !== accountId) return new Set();
  if (useSession.getState().session?.accountId !== accountId) return new Set();
  return state.blocked;
}
