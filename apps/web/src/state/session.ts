import { create } from "zustand";
import type { AccountId } from "@gram/protocol";
import type { WalletProfile } from "../lib/profile.js";
import type { WalletSession } from "../adapters/interfaces.js";

export interface ChatMessage {
  from: AccountId;
  text?: string;
  amount?: number;
}

interface SessionState {
  session: WalletSession | null;
  demo: boolean;
  profiles: Record<string, WalletProfile | null>;
  threads: Record<string, ChatMessage[]>;
  balances: Record<string, number>;
  setSession(session: WalletSession | null, demo: boolean): void;
  setProfile(accountId: string, profile: WalletProfile | null): void;
  openThread(peer: AccountId, seed: ChatMessage[]): void;
  appendMessage(peer: AccountId, message: ChatMessage): void;
  setBalance(accountId: string, amount: number): void;
  reset(): void;
}

const INITIAL_BALANCES: Record<string, number> = {
  "0.0.99120481": 340,
  "0.0.99347715": 125,
};

export const useSession = create<SessionState>((set) => ({
  session: null,
  demo: false,
  profiles: {},
  threads: {},
  balances: { ...INITIAL_BALANCES },
  setSession(session, demo) {
    set({ session, demo });
  },
  setProfile(accountId, profile) {
    set((state) => ({ profiles: { ...state.profiles, [accountId]: profile } }));
  },
  openThread(peer, seed) {
    set((state) => ({
      threads: state.threads[peer] ? state.threads : { ...state.threads, [peer]: seed },
    }));
  },
  appendMessage(peer, message) {
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: [...(state.threads[peer] ?? []), message],
      },
    }));
  },
  setBalance(accountId, amount) {
    set((state) => ({ balances: { ...state.balances, [accountId]: amount } }));
  },
  reset() {
    set({
      session: null,
      demo: false,
      profiles: {},
      threads: {},
      balances: { ...INITIAL_BALANCES },
    });
  },
}));
