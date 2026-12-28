import { create } from "zustand";
import { parseAccountId } from "../lib/account.js";

export type ChatListFilter = "all" | "unread" | "friends" | "groups" | "requests";

interface ShellState {
  search: string;
  inspectorOpen: boolean;
  threadQuery: string;
  listFilter: ChatListFilter;
  profileAccountId: string | null;
  paymentPeer: string | null;
  setSearch(search: string): void;
  setInspectorOpen(open: boolean): void;
  toggleInspector(): void;
  setThreadQuery(query: string): void;
  setListFilter(filter: ChatListFilter): void;
  openProfileCard(accountId: string): void;
  closeProfileCard(): void;
  requestPayment(peer: string): void;
  clearPayment(): void;
  reset(): void;
}

export const useShell = create<ShellState>((set) => ({
  search: "",
  inspectorOpen: false,
  threadQuery: "",
  listFilter: "all",
  profileAccountId: null,
  paymentPeer: null,
  setSearch(search) {
    set({ search });
  },
  setInspectorOpen(inspectorOpen) {
    set({ inspectorOpen });
  },
  toggleInspector() {
    set((state) => ({ inspectorOpen: !state.inspectorOpen }));
  },
  setThreadQuery(threadQuery) {
    set({ threadQuery });
  },
  setListFilter(listFilter) {
    set({ listFilter });
  },
  openProfileCard(accountId) {
    const parsed = parseAccountId(accountId);
    if (!parsed.ok) return;
    set({ profileAccountId: parsed.accountId });
  },
  closeProfileCard() {
    set({ profileAccountId: null });
  },
  requestPayment(peer) {
    const parsed = parseAccountId(peer);
    if (!parsed.ok) return;
    set({ paymentPeer: parsed.accountId });
  },
  clearPayment() {
    set({ paymentPeer: null });
  },
  reset() {
    set({
      search: "",
      inspectorOpen: false,
      threadQuery: "",
      listFilter: "all",
      profileAccountId: null,
      paymentPeer: null,
    });
  },
}));
