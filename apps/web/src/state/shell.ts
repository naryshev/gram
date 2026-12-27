import { create } from "zustand";

export type ChatListFilter = "all" | "unread" | "friends" | "groups";

interface ShellState {
  search: string;
  inspectorOpen: boolean;
  threadQuery: string;
  listFilter: ChatListFilter;
  setSearch(search: string): void;
  setInspectorOpen(open: boolean): void;
  toggleInspector(): void;
  setThreadQuery(query: string): void;
  setListFilter(filter: ChatListFilter): void;
}

export const useShell = create<ShellState>((set) => ({
  search: "",
  inspectorOpen: false,
  threadQuery: "",
  listFilter: "all",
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
}));
