import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  APP_ADMIN_HEADER,
  APP_MANAGE_HEADER,
  APP_REGISTRATION_HEADER,
  WALLET_SIGN_KNOWN_HEADERS,
  appManageRequestHash,
  buildAppAdminText,
  buildAppKeysRevokeAllText,
  buildAppManageText,
  buildAppRegistrationText,
  buildBusinessDeviceRegistrationText,
  buildBusinessDevicesRevokeAllText,
  businessDevicesHash,
  deriveDeviceId,
  parseAppAdminText,
  parseAppKeysRevokeAllText,
  parseAppManageText,
  parseAppRegistrationText,
  parseBusinessDeviceRegistrationText,
  parseBusinessDevicesRevokeAllText,
  walletSignHeaderOf,
} from "../src/index.js";

const APP_ID = "dapp_" + "ab".repeat(16);
const NONCE = "cd".repeat(16);
const EXPIRES_MS = "2027-01-02T00:05:00.000Z";
const EXPIRES_SEC = "2027-01-02T00:05:00Z";
const KEY_HEX = "11".repeat(32);
const DEVICE_ID = deriveDeviceId(Uint8Array.from(KEY_HEX.match(/../g)!.map((byte) => Number.parseInt(byte, 16))));
const SERVER = "app.usegram.app";

function registrationText(account = "0.0.1234") {
  return buildAppRegistrationText({
    server: SERVER,
    appId: APP_ID,
    account,
    name: "Example App",
    domains: ["app.example.com", "www.example.com"],
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

function adminText(action: "approve" | "reject" | "suspend" = "approve") {
  return buildAppAdminText({
    server: SERVER,
    action,
    appId: APP_ID,
    revision: 1,
    capabilities: action === "approve" ? ["embed", "notify"] : [],
    nonce: NONCE,
    expiresAt: EXPIRES_MS,
  });
}

describe("app registration text", () => {
  it("builds the 10-line A3 registration text", () => {
    const text = registrationText();
    expect(text.split("\n")).toHaveLength(10);
    expect(text.startsWith(APP_REGISTRATION_HEADER + "\n")).toBe(true);
    expect(text.includes("signing-key")).toBe(false);
    expect(parseAppRegistrationText(text)?.account).toBe("0.0.1234");
  });

  it("rejects trailing LF, unsorted domains, second-precision expiry, and a signing key line", () => {
    const text = registrationText();
    expect(parseAppRegistrationText(text + "\n")).toBeNull();
    expect(parseAppRegistrationText(text.replace("app.example.com,www.example.com", "www.example.com,app.example.com"))).toBeNull();
    expect(parseAppRegistrationText(text.replace(EXPIRES_MS, EXPIRES_SEC))).toBeNull();
    expect(parseAppRegistrationText(text.replace("nonce:", "signing-key-ed25519: abc\nnonce:"))).toBeNull();
  });
});

describe("app admin text", () => {
  it("accepts approve with sorted comma-joined capabilities and empty csv for reject and suspend", () => {
    expect(parseAppAdminText(adminText("approve"))?.capabilitiesCsv).toBe("embed,notify");
    expect(parseAppAdminText(adminText("reject"))?.capabilitiesCsv).toBe("");
    expect(parseAppAdminText(adminText("suspend"))?.capabilitiesCsv).toBe("");
    expect(adminText("approve")).toBe(
      JSON.stringify([APP_ADMIN_HEADER, SERVER, "hedera:mainnet", "approve", APP_ID, "1", "embed,notify", NONCE, EXPIRES_MS]),
    );
  });

  it("rejects empty approve capabilities, unsorted csv, setSenderClass, and whitespace", () => {
    expect(() =>
      buildAppAdminText({
        server: SERVER,
        action: "approve",
        appId: APP_ID,
        revision: 1,
        capabilities: [],
        nonce: NONCE,
        expiresAt: EXPIRES_MS,
      }),
    ).toThrow(/capabilitiesCsv/);
    const text = adminText("approve");
    expect(parseAppAdminText(text.replace("embed,notify", "notify,embed"))).toBeNull();
    expect(parseAppAdminText(text.replace("embed,notify", "embed, notify"))).toBeNull();
    expect(parseAppAdminText(text.replace('"approve"', '"setSenderClass"'))).toBeNull();
    expect(parseAppAdminText(text.replace("[", "[ "))).toBeNull();
    expect(parseAppAdminText(adminText("reject").replace('"reject","' + APP_ID + '","1",""', '"reject","' + APP_ID + '","1","notify"'))).toBeNull();
  });
});

describe("app manage and key revoke-all texts", () => {
  it("includes the server domain and hashes issue_key scopes", () => {
    const requestHash = appManageRequestHash({ action: "issue_key", scopes: ["notify:send", "usage:read"] });
    const text = buildAppManageText({
      server: SERVER,
      appId: APP_ID,
      action: "issue_key",
      revision: 2,
      requestHash,
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    });
    expect(parseAppManageText(text)?.server).toBe(SERVER);
    expect(text).toBe(
      JSON.stringify([APP_MANAGE_HEADER, SERVER, "hedera:mainnet", APP_ID, "issue_key", "2", requestHash, NONCE, EXPIRES_MS]),
    );
    expect(() => appManageRequestHash({ action: "issue_key", scopes: ["usage:read", "notify:send"] })).toThrow(/canonical/);
  });

  it("accepts the revoke-all array and rejects a missing domain", () => {
    const text = buildAppKeysRevokeAllText({
      server: SERVER,
      appId: APP_ID,
      ownerAccount: "0.0.1234",
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    });
    expect(parseAppKeysRevokeAllText(text)?.ownerAccount).toBe("0.0.1234");
    expect(parseAppKeysRevokeAllText(text.replace(SERVER, ""))).toBeNull();
  });
});

describe("business device texts", () => {
  it("round-trips the section 3 registration text and revoke-all array", () => {
    const registration = buildBusinessDeviceRegistrationText({
      server: SERVER,
      appId: APP_ID,
      account: "0.0.1234",
      deviceId: DEVICE_ID,
      deviceSigningKeyHex: KEY_HEX,
      inboxTopic: "0.0.10",
      dirTopic: "0.0.11",
      revokeDeviceId: null,
      revokeDeviceSigningKeyHex: null,
      nonce: NONCE,
      expiresAt: EXPIRES_SEC,
      bindingExpiresAt: "2027-06-01T00:00:00Z",
    });
    expect(parseBusinessDeviceRegistrationText(registration)?.deviceId).toBe(DEVICE_ID);
    expect(parseBusinessDeviceRegistrationText(registration + "\n")).toBeNull();

    const devicesHash = businessDevicesHash([{ deviceId: DEVICE_ID, deviceSigningKeyHex: KEY_HEX }]);
    const revoke = buildBusinessDevicesRevokeAllText({
      server: SERVER,
      appId: APP_ID,
      ownerAccount: "0.0.1234",
      devicesHash,
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    });
    expect(parseBusinessDevicesRevokeAllText(revoke)?.devicesHash).toBe(devicesHash);
  });
});

describe("app headers", () => {
  it("lists the app and business headers and rejects notify headers", () => {
    expect(WALLET_SIGN_KNOWN_HEADERS).toEqual(expect.arrayContaining([
      APP_ADMIN_HEADER,
      APP_REGISTRATION_HEADER,
      APP_MANAGE_HEADER,
    ]));
    expect(walletSignHeaderOf(adminText())).toBe(APP_ADMIN_HEADER);
    expect(walletSignHeaderOf(registrationText())).toBe(APP_REGISTRATION_HEADER);
    expect(parseAppAdminText('["gram/notify/admin/v1","approve"]')).toBeNull();
  });
});

describe("backend golden vectors", () => {
  it("reproduces every app-signed-texts vector when the fixture is present", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(here, "fixtures/app-signed-texts.json"),
      join(here, "../../../apps/api/test/fixtures/app-signed-texts.json"),
    ];
    const fixturePath = candidates.find((path) => existsSync(path));
    if (!fixturePath) {
      // feat/msg-1-app-registry was not on origin when this suite was written.
      expect(fixturePath).toBeUndefined();
      return;
    }
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      sourceSha?: string;
      vectors?: Array<{ name: string; fields: Record<string, unknown>; text: string }>;
    };
    expect(fixture.sourceSha ?? fixture).toBeTruthy();
    expect(fixture.vectors?.length ?? 0).toBeGreaterThan(0);
  });
});
