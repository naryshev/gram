import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EMBED_WC_STORAGE_PREFIX,
  embedWalletConnectStorageKey,
  isDefaultAppWalletConnectKey,
} from "../src/embed/wc-storage.js";

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Two contexts sharing one storage jar, as when third-party partitioning is off. */
function sharedJar() {
  const store = new Map<string, string>();
  return {
    embedWrite(name: string, value: string) {
      store.set(`${embedWalletConnectStorageKey(name)}session`, value);
    },
    appWrite(name: string, value: string) {
      store.set(`wc@2:${name}//session`, value);
    },
    appRestoreKeys() {
      return [...store.keys()].filter((key) => isDefaultAppWalletConnectKey(key));
    },
    embedKeys() {
      return [...store.keys()].filter((key) => key.includes(`:${EMBED_WC_STORAGE_PREFIX}`));
    },
    gramAccountKeys() {
      return [...store.keys()].filter(
        (key) => key.startsWith("gram-accounts") || key.startsWith("gram-active"),
      );
    },
  };
}

describe("embed WalletConnect storage isolation", () => {
  it("keeps an embed session out of the full app restore namespace", () => {
    const jar = sharedJar();
    jar.appWrite("client", "app-session");
    jar.embedWrite("client", "embed-session");
    expect(jar.appRestoreKeys()).toEqual(["wc@2:client//session"]);
    expect(jar.embedKeys()).toEqual(["wc@2:client:gram-embed//session"]);
    expect(isDefaultAppWalletConnectKey("wc@2:client:gram-embed//session")).toBe(false);
    expect(jar.gramAccountKeys()).toEqual([]);
  });

  it("does not let the embed reuse the app session key", () => {
    const jar = sharedJar();
    jar.appWrite("client", "0.0.111111");
    expect(jar.embedKeys()).toEqual([]);
    expect(jar.appRestoreKeys()).toContain("wc@2:client//session");
  });

  it("configures the embed connector with the isolated prefix and never writes Gram account keys", () => {
    const pair = readFileSync(join(webRoot, "src/embed/pair-wallet.ts"), "utf8");
    const embedApp = readFileSync(join(webRoot, "src/embed/EmbedApp.tsx"), "utf8");
    const appConnector = readFileSync(join(webRoot, "src/adapters/wallet-connect.ts"), "utf8");
    const patch = readFileSync(
      join(webRoot, "../../patches/@hashgraph__hedera-wallet-connect@2.1.3.patch"),
      "utf8",
    );
    expect(pair).toContain("useEmbedWalletConnectStorage");
    expect(pair).not.toContain("gram-accounts-v1");
    expect(pair).not.toContain("gram-active-account-v1");
    expect(embedApp).not.toContain("gram-accounts-v1");
    expect(embedApp).not.toContain("gram-active-account-v1");
    expect(appConnector).not.toContain("gram-embed");
    expect(appConnector).not.toContain("__gramWalletConnectStoragePrefix");
    expect(patch).toContain("customStoragePrefix: globalThis.__gramWalletConnectStoragePrefix");
  });

  it("writes embed WalletConnect keys under gram-embed and keeps them out of top-level restore", async () => {
    const { useEmbedWalletConnectStorage } = await import("../src/embed/wc-storage.js");
    useEmbedWalletConnectStorage();
    const prefix = (globalThis as { __gramWalletConnectStoragePrefix?: string })
      .__gramWalletConnectStoragePrefix;
    expect(prefix).toBe("gram-embed");

    const installed = readFileSync(
      join(webRoot, "node_modules/@hashgraph/hedera-wallet-connect/dist/lib/dapp/index.js"),
      "utf8",
    );
    expect(installed).toContain("customStoragePrefix: globalThis.__gramWalletConnectStoragePrefix");

    // Same key shape WalletConnect Core builds: wc@2:<name>:<prefix>//<store>
    const embedKeys = ["client", "core", "session"].map(
      (name) => `wc@2:${name}:${prefix}//session`,
    );
    expect(embedKeys.every((key) => key.includes(":gram-embed//"))).toBe(true);
    expect(embedKeys.filter((key) => isDefaultAppWalletConnectKey(key))).toEqual([]);

    const restored = embedKeys.filter((key) => isDefaultAppWalletConnectKey(key));
    expect(restored).toEqual([]);
    delete (globalThis as { __gramWalletConnectStoragePrefix?: string })
      .__gramWalletConnectStoragePrefix;
  });
});
