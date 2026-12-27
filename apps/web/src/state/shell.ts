import { create } from "zustand";

interface ShellState {
  search: string;
  inspectorOpen: boolean;
  threadQuery: string;
  setSearch(search: string): void;
  setInspectorOpen(open: boolean): void;
  toggleInspector(): void;
  setThreadQuery(query: string): void;
}

export const useShell = create<ShellState>((set) => ({
  search: "",
  inspectorOpen: true,
  threadQuery: "",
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
}));
