import { WalletKit } from "@reown/walletkit";
import { Core } from "@walletconnect/core";

const projectId = window.__GRAM_E2E_PROJECT_ID__;

async function startWallet() {
  const core = new Core({ projectId });
  const wallet = await WalletKit.init({
    core,
    metadata: {
      name: "Gram e2e wallet",
      description: "Approves the embed pairing e2e",
      url: window.location.origin,
      icons: [],
    },
  });
  wallet.on("session_proposal", async (proposal) => {
    const requested = {
      ...(proposal.params.requiredNamespaces ?? {}),
      ...(proposal.params.optionalNamespaces ?? {}),
    };
    const namespaces = {};
    for (const [key, namespace] of Object.entries(requested)) {
      const chains = namespace.chains?.length ? namespace.chains : ["hedera:mainnet"];
      namespaces[key] = {
        chains,
        methods: namespace.methods ?? [],
        events: namespace.events ?? [],
        accounts: chains.map((chain) => `${chain}:0.0.1234`),
      };
    }
    await wallet.approveSession({ id: proposal.id, namespaces });
  });
  window.__gramE2ePair = async (uri) => {
    await wallet.pair({ uri });
  };
  window.__gramE2eWalletReady = true;
}

startWallet().catch((error) => {
  window.__gramE2eWalletError = String(error);
});
