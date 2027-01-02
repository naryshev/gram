import { create } from "zustand";
import { isHederaWalletSession, type HederaWalletSession } from "../adapters/hedera-session.js";
import type { WalletSession } from "../adapters/interfaces.js";
import { markSessionNotLive } from "../lib/multi-account.js";

interface SplashReleaseState {
  /** False while the cold-launch splash is waiting for "Tap to enter". */
  splashReleased: boolean;
}

// Released by default so components rendered outside the app shell behave normally.
export const useSplashRelease = create<SplashReleaseState>(() => ({ splashReleased: true }));

let waiters: Array<() => void> = [];

export function isSplashReleased(): boolean {
  return useSplashRelease.getState().splashReleased;
}

export function holdForSplash(): void {
  if (isSplashReleased()) useSplashRelease.setState({ splashReleased: false });
}

export function releaseSplash(): void {
  if (!isSplashReleased()) useSplashRelease.setState({ splashReleased: true });
  const pending = waiters;
  waiters = [];
  for (const resolve of pending) resolve();
}

export function waitForSplashRelease(): Promise<void> {
  if (isSplashReleased()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    waiters.push(resolve);
  });
}

/** Wallet prompts from a restored session wait until the user enters the app. */
export function gateSessionUntilSplashRelease(session: WalletSession): WalletSession {
  if (isSplashReleased()) return session;
  markSessionNotLive(session);
  const gated: WalletSession = {
    ...session,
    async signMessage(ascii) {
      await waitForSplashRelease();
      return session.signMessage(ascii);
    },
  };
  if (isHederaWalletSession(session)) {
    const hedera: HederaWalletSession = {
      ...gated,
      async executeTransaction(bytes: Uint8Array, options?: { beforeRequest?: () => void }) {
        await waitForSplashRelease();
        return session.executeTransaction(bytes, options);
      },
    };
    markSessionNotLive(hedera);
    return hedera;
  }
  markSessionNotLive(gated);
  return gated;
}
