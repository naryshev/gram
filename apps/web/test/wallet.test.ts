import { describe, expect, it } from "vitest";
import { decodeBase64Url } from "@gram/protocol";
import { assertMainnetSession, connectWallet } from "../src/adapters/chain-wallet.js";
import { createDemoLedger } from "../src/adapters/demo-ledger.js";
import { createDemoWalletConnector, DEMO_ACCOUNT_ID } from "../src/adapters/demo-wallet.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { normalizeWalletSignature } from "../src/lib/signature.js";

describe("wallet adapter boundary", () => {
  it("connects the demo TestWallet stand-in on mainnet with a 0.0.x account", async () => {
    const session = await connectWallet(createDemoWalletConnector());
    expect(session.accountId).toBe(DEMO_ACCOUNT_ID);
    expect(session.network).toBe("mainnet");
    const signed = await session.signMessage("gram: link device");
    expect(signed.signatureMapB64url).not.toMatch(/[+/=]/);
    expect(decodeBase64Url(signed.signatureMapB64url)).not.toBeNull();
  });

  it("rejects a wallet session that returns a 0x EVM address", async () => {
    const connector = createDemoWalletConnector({
      forceAccountId: "0x52908400098527886E0F7030069857D2E4169EE7",
    });
    await expect(connectWallet(connector)).rejects.toThrow(EVM_ACCOUNT_MESSAGE);
  });

  it("rejects a non-mainnet session", () => {
    expect(() =>
      assertMainnetSession({
        accountId: "0.0.123",
        network: "testnet",
        async signMessage() {
          return { signatureMapB64url: "abc" };
        },
        async disconnect() {},
      }),
    ).toThrow(/mainnet/);
  });

  it("normalizes wallet hex and standard base64 to unpadded base64url", () => {
    expect(normalizeWalletSignature("01020304")).toBe("AQIDBA");
    expect(normalizeWalletSignature("AQIDBA==")).toBe("AQIDBA");
    expect(normalizeWalletSignature("AQIDBA")).toBe("AQIDBA");
  });

  it("exposes demo profile customizations through the additive adapter hook", async () => {
    const connector = createDemoWalletConnector();
    await expect(connector.readProfile(DEMO_ACCOUNT_ID)).resolves.toMatchObject({
      displayName: "maya.hbar",
      sourceWallet: "HashPack",
    });
    await expect(connector.readProfile("0.0.99347715")).resolves.toMatchObject({
      displayName: "Theo",
      sourceWallet: "Kabila",
    });
    await expect(connector.readProfile("0xabc")).resolves.toBeNull();
  });

  it("records demo ledger messages on the FakeLedger stand-in", async () => {
    const ledger = createDemoLedger();
    const topic = await ledger.createTopic({ memo: "gram/1 conv" });
    const submitted = await ledger.submit(topic, new TextEncoder().encode("hello"));
    const messages = await ledger.getMessages(topic, {});
    expect(submitted.lastSeq).toBe(1);
    expect(messages).toHaveLength(1);
    expect(new TextDecoder().decode(messages[0]?.payload)).toBe("hello");
  });
});
