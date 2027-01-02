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

  it("normalizes unsorted and duplicate builder capabilities and ignores them on reject", () => {
    const unsorted = buildAppAdminText({
      server: SERVER,
      action: "approve",
      appId: APP_ID,
      revision: 1,
      capabilities: ["notify", "embed", "notify"],
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    });
    expect(unsorted).toBe(adminText("approve"));
    const rejected = buildAppAdminText({
      server: SERVER,
      action: "reject",
      appId: APP_ID,
      revision: 1,
      capabilities: ["context", "notify"],
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    });
    expect(parseAppAdminText(rejected)?.capabilitiesCsv).toBe("");
  });

  it("rejects empty approve capabilities, unsorted csv, duplicate csv, setSenderClass, and whitespace", () => {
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
    expect(parseAppAdminText(text.replace("embed,notify", "embed,notify,embed"))).toBeNull();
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
    expect(appManageRequestHash({ action: "issue_key", scopes: ["usage:read", "notify:send", "usage:read"] })).toBe(requestHash);
    expect(appManageRequestHash({ action: "issue_key", scopes: ["usage:read", "notify:send"] })).toBe(requestHash);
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
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures/app-signed-texts.json");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    domain: string;
    registration: {
      input: {
        appId: string;
        account: string;
        name: string;
        domains: string[];
        nonce: string;
        expiresAt: string;
      };
      text: string;
    };
    admin: Array<{
      input: {
        action: "approve" | "reject" | "suspend";
        appId: string;
        revision: number;
        capabilities: string[];
        nonce: string;
        expiresAt: string;
      };
      text: string;
    }>;
    manage: {
      input: {
        appId: string;
        action: "issue_key";
        revision: number;
        scopes: string[];
        nonce: string;
        expiresAt: string;
      };
      requestHashInput: string;
      requestHash: string;
      text: string;
    };
    revokeAll: {
      input: { appId: string; ownerAccount: string; nonce: string; expiresAt: string };
      text: string;
    };
  };

  it("records the Backend source SHA next to the copied fixture", () => {
    const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/README.md"), "utf8");
    expect(readme).toContain("f9019500ab9b86013a44bfd10ef789b8c0288b75");
    expect(existsSync(fixturePath)).toBe(true);
  });

  it("byte-compares registration and revoke-all builders and round-trips the parsers", () => {
    const registration = buildAppRegistrationText({ server: fixture.domain, ...fixture.registration.input });
    expect(registration).toBe(fixture.registration.text);
    const parsedRegistration = parseAppRegistrationText(fixture.registration.text);
    expect(parsedRegistration).not.toBeNull();
    expect(buildAppRegistrationText(parsedRegistration!)).toBe(fixture.registration.text);

    const revoke = buildAppKeysRevokeAllText({ server: fixture.domain, ...fixture.revokeAll.input });
    expect(revoke).toBe(fixture.revokeAll.text);
    const parsedRevoke = parseAppKeysRevokeAllText(fixture.revokeAll.text);
    expect(parsedRevoke).not.toBeNull();
    expect(buildAppKeysRevokeAllText(parsedRevoke!)).toBe(fixture.revokeAll.text);
  });

  it("byte-compares each admin vector from the fixture input and round-trips the parser", () => {
    for (const row of fixture.admin) {
      const text = buildAppAdminText({
        server: fixture.domain,
        action: row.input.action,
        appId: row.input.appId,
        revision: row.input.revision,
        capabilities: row.input.capabilities as never,
        nonce: row.input.nonce,
        expiresAt: row.input.expiresAt,
      });
      expect(text, row.input.action).toBe(row.text);
      const parsed = parseAppAdminText(row.text);
      expect(parsed, row.input.action).not.toBeNull();
      expect(
        buildAppAdminText({
          server: parsed!.server,
          action: parsed!.action,
          appId: parsed!.appId,
          revision: parsed!.revision,
          capabilities: parsed!.capabilities,
          nonce: parsed!.nonce,
          expiresAt: parsed!.expiresAt,
        }),
      ).toBe(row.text);
    }
  });

  it("byte-compares the manage vector, including the issue_key request hash", () => {
    expect(JSON.stringify(["scopes", [...fixture.manage.input.scopes].sort()])).toBe(fixture.manage.requestHashInput);
    const requestHash = appManageRequestHash({ action: "issue_key", scopes: fixture.manage.input.scopes });
    expect(requestHash).toBe(fixture.manage.requestHash);
    const text = buildAppManageText({
      server: fixture.domain,
      appId: fixture.manage.input.appId,
      action: fixture.manage.input.action,
      revision: fixture.manage.input.revision,
      requestHash: fixture.manage.requestHash,
      nonce: fixture.manage.input.nonce,
      expiresAt: fixture.manage.input.expiresAt,
    });
    expect(text).toBe(fixture.manage.text);
    const parsed = parseAppManageText(fixture.manage.text);
    expect(parsed).not.toBeNull();
    expect(buildAppManageText(parsed!)).toBe(fixture.manage.text);
  });
});
