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

function gateDefinedMethod<Args extends unknown[], Result>(
  session: WalletSession,
  method: ((...args: Args) => Promise<Result>) | undefined,
): ((...args: Args) => Promise<Result>) | undefined {
  if (!method) return undefined;
  const gated = async (...args: Args) => {
    await waitForSplashRelease();
    return method.apply(session, args);
  };
  // Keep the inner method's arity so callers that inspect length still match.
  Object.defineProperty(gated, "length", { value: method.length });
  return gated;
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
  // Only wrap methods the inner session actually defines. A missing method must
  // stay missing so signWalletBinding can fall back to signMessage.
  const signBinding = gateDefinedMethod(session, session.signBinding);
  if (signBinding) gated.signBinding = signBinding;
  else delete gated.signBinding;
  const signRevocation = gateDefinedMethod(session, session.signRevocation);
  if (signRevocation) gated.signRevocation = signRevocation;
  else delete gated.signRevocation;
  const signLogin = gateDefinedMethod(session, session.signLogin);
  if (signLogin) gated.signLogin = signLogin;
  else delete gated.signLogin;
  const signManageDevices = gateDefinedMethod(session, session.signManageDevices);
  if (signManageDevices) gated.signManageDevices = signManageDevices;
  else delete gated.signManageDevices;
  const signDeviceReset = gateDefinedMethod(session, session.signDeviceReset);
  if (signDeviceReset) gated.signDeviceReset = signDeviceReset;
  else delete gated.signDeviceReset;
  const signHistoryBackup = gateDefinedMethod(session, session.signHistoryBackup);
  if (signHistoryBackup) gated.signHistoryBackup = signHistoryBackup;
  else delete gated.signHistoryBackup;
  const signAppAdmin = gateDefinedMethod(session, session.signAppAdmin);
  if (signAppAdmin) gated.signAppAdmin = signAppAdmin;
  else delete gated.signAppAdmin;
  const signAppRegistration = gateDefinedMethod(session, session.signAppRegistration);
  if (signAppRegistration) gated.signAppRegistration = signAppRegistration;
  else delete gated.signAppRegistration;
  const signAppManage = gateDefinedMethod(session, session.signAppManage);
  if (signAppManage) gated.signAppManage = signAppManage;
  else delete gated.signAppManage;
  const signAppKeysRevokeAll = gateDefinedMethod(session, session.signAppKeysRevokeAll);
  if (signAppKeysRevokeAll) gated.signAppKeysRevokeAll = signAppKeysRevokeAll;
  else delete gated.signAppKeysRevokeAll;
  const signBusinessDeviceRegistration = gateDefinedMethod(session, session.signBusinessDeviceRegistration);
  if (signBusinessDeviceRegistration) gated.signBusinessDeviceRegistration = signBusinessDeviceRegistration;
  else delete gated.signBusinessDeviceRegistration;
  const signBusinessDevicesRevokeAll = gateDefinedMethod(session, session.signBusinessDevicesRevokeAll);
  if (signBusinessDevicesRevokeAll) gated.signBusinessDevicesRevokeAll = signBusinessDevicesRevokeAll;
  else delete gated.signBusinessDevicesRevokeAll;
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
