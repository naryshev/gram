import { MemoryDirectory } from "@gram/crypto";
import { defaultProfileProviders, type WalletProfileProvider } from "../lib/profile.js";
import { createPendingChainConnector, type SupportedWalletId } from "./chain-wallet.js";
import { createDemoLedger } from "./demo-ledger.js";
import { createDemoWalletConnector, DEMO_PROFILES } from "./demo-wallet.js";
import type { FakeLedger, ProfileAwareConnector, WalletConnector } from "./interfaces.js";

export type RuntimeMode = "demo" | "live";

export interface AppRuntime {
  mode: RuntimeMode;
  ledger: FakeLedger;
  directory: MemoryDirectory;
  demoConnector: ProfileAwareConnector;
  liveConnector(wallet: SupportedWalletId, label: string): WalletConnector;
  profileProviders: WalletProfileProvider[];
}

const demoProfileProvider: WalletProfileProvider = {
  id: "demo",
  walletName: "Demo wallet",
  async getProfile(accountId) {
    return DEMO_PROFILES[accountId] ?? null;
  },
};

export function createDemoRuntime(): AppRuntime {
  const demoConnector = createDemoWalletConnector();
  return {
    mode: "demo",
    ledger: createDemoLedger(),
    directory: new MemoryDirectory(),
    demoConnector,
    liveConnector(_wallet, label) {
      return createPendingChainConnector(label);
    },
    profileProviders: defaultProfileProviders([
      demoProfileProvider,
      {
        id: "demo-wallet-adapter",
        walletName: "Demo wallet",
        getProfile: (accountId) => demoConnector.readProfile(accountId),
      },
    ]),
  };
}
