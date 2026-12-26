import { create } from "zustand";
import type { AccountId } from "@gram/protocol";
import type { WalletProfile } from "../lib/profile.js";
import type { WalletSession } from "../adapters/interfaces.js";
import type { ChatBubble } from "../lib/chat-service.js";
import { mergeChatBubbles } from "../lib/bubbles.js";

export function groupThreadKey(groupId: string): string {
  return `group:${groupId}`;
}

interface SessionState {
  session: WalletSession | null;
  profiles: Record<string, WalletProfile | null>;
  threads: Record<string, ChatBubble[]>;
  setSession(session: WalletSession | null): void;
  setProfile(accountId: string, profile: WalletProfile | null): void;
  openThread(peer: AccountId): void;
  setThread(peer: AccountId, messages: ChatBubble[]): void;
  appendMessage(peer: AccountId, message: ChatBubble): void;
  mergeThread(peer: AccountId, messages: ChatBubble[]): void;
  reset(): void;
}

export const useSession = create<SessionState>((set) => ({
  session: null,
  profiles: {},
  threads: {},
  setSession(session) {
    set({ session });
  },
  setProfile(accountId, profile) {
    set((state) => ({ profiles: { ...state.profiles, [accountId]: profile } }));
  },
  openThread(peer) {
    set((state) => ({
      threads: state.threads[peer] ? state.threads : { ...state.threads, [peer]: [] },
    }));
  },
  setThread(peer, messages) {
    set((state) => ({ threads: { ...state.threads, [peer]: messages } }));
  },
  appendMessage(peer, message) {
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: [...(state.threads[peer] ?? []), message],
      },
    }));
  },
  mergeThread(peer, messages) {
    set((state) => ({
      threads: {
        ...state.threads,
        [peer]: mergeChatBubbles(state.threads[peer] ?? [], messages),
      },
    }));
  },
  reset() {
    set({ session: null, profiles: {}, threads: {} });
  },
}));
