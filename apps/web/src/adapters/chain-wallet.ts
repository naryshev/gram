import { parseAccountId } from "../lib/account.js";
import type { WalletConnector, WalletSession } from "./interfaces.js";
import { isSplashReleased, waitForSplashRelease } from "../state/splash-release.js";
import { openHashPackForConnect } from "./wallet-connect.js";

/** Reject a session whose account is not native `0.0.<num>` on mainnet. */
export function assertMainnetSession(session: WalletSession): WalletSession {
  const parsed = parseAccountId(session.accountId);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  if (session.network !== "mainnet") {
    throw new Error("Gram runs on Hedera mainnet. This wallet session is on another network.");
  }
  return { ...session, accountId: parsed.accountId, kind: session.kind };
}

export async function connectWallet(connector: WalletConnector): Promise<WalletSession> {
  // iOS/Android drop HashPack handoff after the first await. Fire the deep link
  // while this call is still inside the Connect tap.
  openHashPackForConnect();
  if (!isSplashReleased()) await waitForSplashRelease();
  return assertMainnetSession(await connector.connect());
}
