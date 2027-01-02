import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { requestHash } from "../src/apps/crypto.js";
import { buildBusinessDeviceRegistrationText, buildBusinessDevicesRevokeAllText } from "./business-signed-texts.js";

type WithoutDomain<T> = Omit<T, "domain">;
const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/app-signed-texts.json", import.meta.url), "utf8"),
) as {
  domain: string;
  registration: { text: string };
  admin: Array<{ text: string }>;
  manage: { input: { action: string; scopes: string[] }; requestHashInput: string; requestHash: string; text: string };
  revokeAll: { text: string };
  businessDeviceRegistration: {
    input: WithoutDomain<Parameters<typeof buildBusinessDeviceRegistrationText>[0]>;
    text: string;
  };
  businessDevicesRevokeAll: {
    input: WithoutDomain<Parameters<typeof buildBusinessDevicesRevokeAllText>[0]>;
    devicesHashInput: string;
    devicesHash: string;
    text: string;
  };
};

function serverOf(text: string): string | undefined {
  if (text.startsWith("[")) return (JSON.parse(text) as string[])[1];
  return text.split("\n").find((line) => line.startsWith("server: "))?.slice("server: ".length);
}

describe("business device signed text golden vectors", () => {
  it("business device registration text matches the vector byte for byte", () => {
    const v = vectors.businessDeviceRegistration;
    expect(buildBusinessDeviceRegistrationText({ domain: vectors.domain, ...v.input })).toBe(v.text);
    expect(v.input.expiresAt).toMatch(/\.\d{3}Z$/);
    expect(v.input.account).toMatch(/^0\.0\.(0|[1-9][0-9]*)$/);
  });

  it("business devices revoke-all text and devicesHash match the vector byte for byte", () => {
    const v = vectors.businessDevicesRevokeAll;
    expect(requestHash(JSON.parse(v.devicesHashInput))).toBe(v.devicesHash);
    expect(buildBusinessDevicesRevokeAllText({ domain: vectors.domain, ...v.input })).toBe(v.text);
    expect(
      buildBusinessDevicesRevokeAllText({ domain: vectors.domain, ...v.input, devices: [...v.input.devices].reverse() }),
    ).toBe(v.text);
    expect(v.input.expiresAt).toMatch(/\.\d{3}Z$/);
    expect(v.input.ownerAccount).toMatch(/^0\.0\.(0|[1-9][0-9]*)$/);
  });

  it("every vector names the WALLET_SIGNIN_DOMAIN fixture value as its server", () => {
    const texts = [
      vectors.registration.text,
      ...vectors.admin.map((v) => v.text),
      vectors.manage.text,
      vectors.revokeAll.text,
      vectors.businessDeviceRegistration.text,
      vectors.businessDevicesRevokeAll.text,
    ];
    expect(vectors.domain).toBe("app.usegram.app");
    for (const text of texts) expect(serverOf(text)).toBe(vectors.domain);
  });

  it("manage vector requestHash is recomputed from the mutation", () => {
    const v = vectors.manage;
    const canonical = JSON.stringify(["scopes", [...v.input.scopes].sort()]);
    expect(v.input.action).toBe("issue_key");
    expect(canonical).toBe(v.requestHashInput);
    expect(requestHash(JSON.parse(canonical))).toBe((JSON.parse(v.text) as string[])[6]);
  });
});
