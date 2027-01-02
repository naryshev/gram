import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      expiresAt: EXPIRES_MS,
      bindingExpiresAt: "2027-06-01T00:00:00.000Z",
    });
    expect(parseBusinessDeviceRegistrationText(registration)?.deviceId).toBe(DEVICE_ID);
    expect(parseBusinessDeviceRegistrationText(registration + "\n")).toBeNull();
    expect(parseBusinessDeviceRegistrationText(registration.replace(EXPIRES_MS, EXPIRES_SEC))).toBeNull();
    expect(parseBusinessDeviceRegistrationText(registration.replace("2027-06-01T00:00:00.000Z", "2027-06-01T00:00:00Z"))).toBeNull();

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
    businessDeviceRegistration: {
      input: {
        appId: string;
        account: string;
        deviceId: string;
        deviceSigningKeyHex: string;
        inboxTopic: string;
        dirTopic: string;
        revokeDeviceId: string | null;
        revokeDeviceSigningKeyHex: string | null;
        nonce: string;
        expiresAt: string;
        bindingExpiresAt: string;
      };
      text: string;
    };
    businessDevicesRevokeAll: {
      input: {
        appId: string;
        ownerAccount: string;
        devices: Array<{ deviceId: string; deviceSigningKeyHex: string }>;
        nonce: string;
        expiresAt: string;
      };
      devicesHashInput: string;
      devicesHash: string;
      text: string;
    };
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records the Backend source SHA next to the copied fixture", () => {
    const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/README.md"), "utf8");
    expect(readme).toContain("8fc55558bfd89a71d57d61d818398981ff386c7f");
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

  it("byte-compares business registration and revoke-all vectors and round-trips the parsers", () => {
    // The fixture binding expiry is 180 days from the vector clock, not from the wall clock.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-02T03:00:00.000Z"));

    const registration = buildBusinessDeviceRegistrationText({
      server: fixture.domain,
      ...fixture.businessDeviceRegistration.input,
    });
    expect(registration).toBe(fixture.businessDeviceRegistration.text);
    const parsedRegistration = parseBusinessDeviceRegistrationText(fixture.businessDeviceRegistration.text);
    expect(parsedRegistration).not.toBeNull();
    expect(buildBusinessDeviceRegistrationText(parsedRegistration!)).toBe(fixture.businessDeviceRegistration.text);
    expect(parseBusinessDeviceRegistrationText(
      fixture.businessDeviceRegistration.text.replaceAll(".678Z", "Z"),
    )).toBeNull();

    const devicesHash = businessDevicesHash(fixture.businessDevicesRevokeAll.input.devices);
    expect(devicesHash).toBe(fixture.businessDevicesRevokeAll.devicesHash);
    const pairs = [...fixture.businessDevicesRevokeAll.input.devices]
      .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0))
      .map((device) => [device.deviceId, device.deviceSigningKeyHex]);
    expect(JSON.stringify(pairs)).toBe(fixture.businessDevicesRevokeAll.devicesHashInput);

    const revoke = buildBusinessDevicesRevokeAllText({
      server: fixture.domain,
      appId: fixture.businessDevicesRevokeAll.input.appId,
      ownerAccount: fixture.businessDevicesRevokeAll.input.ownerAccount,
      devicesHash: fixture.businessDevicesRevokeAll.devicesHash,
      nonce: fixture.businessDevicesRevokeAll.input.nonce,
      expiresAt: fixture.businessDevicesRevokeAll.input.expiresAt,
    });
    expect(revoke).toBe(fixture.businessDevicesRevokeAll.text);
    const parsedRevoke = parseBusinessDevicesRevokeAllText(fixture.businessDevicesRevokeAll.text);
    expect(parsedRevoke).not.toBeNull();
    expect(buildBusinessDevicesRevokeAllText(parsedRevoke!)).toBe(fixture.businessDevicesRevokeAll.text);
  });
});

describe("security review parser pins", () => {
  it("P01 rejects a non-canonical app id", () => {
    expect(parseAppAdminText(adminText().replace(APP_ID, "dapp_xyz"))).toBeNull();
  });

  it("P02 rejects a nonce that is not 32 lowercase hex characters", () => {
    expect(parseAppAdminText(adminText().replace(NONCE, "zz".repeat(16)))).toBeNull();
  });

  it("P03 rejects second-precision admin expiry", () => {
    expect(parseAppAdminText(adminText().replace(EXPIRES_MS, EXPIRES_SEC))).toBeNull();
  });

  it("P04 rejects unsorted registration domains", () => {
    const text = registrationText();
    expect(parseAppRegistrationText(text.replace("app.example.com,www.example.com", "www.example.com,app.example.com"))).toBeNull();
  });

  it("P05 rejects a registration name containing colon-space or a control character", () => {
    expect(() =>
      buildAppRegistrationText({
        server: SERVER,
        appId: APP_ID,
        account: "0.0.1234",
        name: "Bad: Name",
        domains: ["app.example.com"],
        nonce: NONCE,
        expiresAt: EXPIRES_MS,
      }),
    ).toThrow(/canonical/);
    expect(() =>
      buildAppRegistrationText({
        server: SERVER,
        appId: APP_ID,
        account: "0.0.1234",
        name: "Bad\u0007Name",
        domains: ["app.example.com"],
        nonce: NONCE,
        expiresAt: EXPIRES_MS,
      }),
    ).toThrow(/canonical/);
  });

  it("P07 rejects business revoke-all expiry without milliseconds", () => {
    const devicesHash = businessDevicesHash([{ deviceId: DEVICE_ID, deviceSigningKeyHex: KEY_HEX }]);
    expect(() =>
      buildBusinessDevicesRevokeAllText({
        server: SERVER,
        appId: APP_ID,
        ownerAccount: "0.0.1234",
        devicesHash,
        nonce: NONCE,
        expiresAt: EXPIRES_SEC,
      }),
    ).toThrow(/canonical/);
    const text = buildBusinessDevicesRevokeAllText({
      server: SERVER,
      appId: APP_ID,
      ownerAccount: "0.0.1234",
      devicesHash,
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    });
    expect(parseBusinessDevicesRevokeAllText(text.replace(EXPIRES_MS, EXPIRES_SEC))).toBeNull();
  });

  it("P08 rejects a binding expiry in 2099 or already in the past", () => {
    const base = {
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
      expiresAt: EXPIRES_MS,
    };
    expect(() => buildBusinessDeviceRegistrationText({ ...base, bindingExpiresAt: "2099-01-01T00:00:00.000Z" })).toThrow(/canonical/);
    expect(() => buildBusinessDeviceRegistrationText({ ...base, bindingExpiresAt: "2020-01-01T00:00:00.000Z" })).toThrow(/canonical/);
    expect(() => buildBusinessDeviceRegistrationText({ ...base, bindingExpiresAt: "2027-06-01T00:00:00Z" })).toThrow(/canonical/);
  });

  it("P09 rejects an account outside 0.0.N", () => {
    expect(() =>
      buildAppRegistrationText({
        server: SERVER,
        appId: APP_ID,
        account: "1.0.1234",
        name: "Example App",
        domains: ["app.example.com"],
        nonce: NONCE,
        expiresAt: EXPIRES_MS,
      }),
    ).toThrow(/canonical/);
    expect(parseAppRegistrationText(registrationText().replace("account: 0.0.1234", "account: 0.1.1234"))).toBeNull();
  });

  it("P11 rejects JSON with insignificant whitespace", () => {
    expect(parseAppManageText(buildAppManageText({
      server: SERVER,
      appId: APP_ID,
      action: "delete_webhook",
      revision: 1,
      requestHash: appManageRequestHash({ action: "delete_webhook" }),
      nonce: NONCE,
      expiresAt: EXPIRES_MS,
    }).replace("[", "[ "))).toBeNull();
  });
});
