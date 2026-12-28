import { encodeBase64Url } from "@gram/protocol";
import { describe, expect, it } from "vitest";
import {
  DevicesPrepareRequestSchema,
  DevicesRegisterRequestSchema,
  DirectoryResponseSchema,
  GroupsCreateRequestSchema,
  InviteGetResponseSchema,
  InvitesCreateRequestSchema,
  ServersInviteResponseSchema,
  TopicsCreateRequestSchema,
} from "../src/index.js";

const devicePk = encodeBase64Url(new Uint8Array(32));
const walletSig = encodeBase64Url(new Uint8Array(64).fill(7));

describe("solo group schemas", () => {
  it("allows omitted or empty members and still rejects 0x accounts", () => {
    expect(GroupsCreateRequestSchema.parse({}).members).toEqual([]);
    expect(GroupsCreateRequestSchema.parse({ members: [] }).members).toEqual([]);
    expect(GroupsCreateRequestSchema.parse({ members: ["0.0.1"] }).members).toEqual(["0.0.1"]);
    expect(GroupsCreateRequestSchema.safeParse({ members: ["0xabc"] }).success).toBe(false);
    expect(
      TopicsCreateRequestSchema.parse({ kind: "group", members: [] }).members,
    ).toEqual([]);
    expect(TopicsCreateRequestSchema.safeParse({ kind: "group", members: ["0x1"] }).success).toBe(
      false,
    );
  });
});

describe("invite schemas", () => {
  it("accepts ttlSeconds and returns expiresAt on create and lookup", () => {
    expect(
      InvitesCreateRequestSchema.parse({ conversationId: "conv-1", ttlSeconds: 3600 }).ttlSeconds,
    ).toBe(3600);
    expect(InvitesCreateRequestSchema.safeParse({ conversationId: "conv-1", ttlSeconds: 0 }).success).toBe(
      false,
    );
    expect(
      ServersInviteResponseSchema.parse({
        code: "abc",
        expires: "2026-12-31T00:00:00.000Z",
        expiresAt: "2026-12-31T00:00:00.000Z",
      }).expiresAt,
    ).toBe("2026-12-31T00:00:00.000Z");
    expect(
      ServersInviteResponseSchema.parse({
        code: "abc",
        expires: "2026-12-31T00:00:00.000Z",
      }).expires,
    ).toBe("2026-12-31T00:00:00.000Z");
    expect(
      InviteGetResponseSchema.parse({
        code: "abc",
        serverId: null,
        conversationId: "conv-1",
        expires: "2026-12-31T00:00:00.000Z",
        expiresAt: "2026-12-31T00:00:00.000Z",
        revoked: false,
        expired: false,
        uses: 0,
        maxUses: null,
      }).expiresAt,
    ).toBe("2026-12-31T00:00:00.000Z");
  });
});

describe("deviceLabel schemas", () => {
  it("accepts optional deviceLabel on prepare/register and directory entries", () => {
    expect(
      DevicesPrepareRequestSchema.parse({
        account: "0.0.1",
        devicePk,
        deviceLabel: "Chrome on Windows",
      }).deviceLabel,
    ).toBe("Chrome on Windows");
    expect(
      DevicesRegisterRequestSchema.parse({
        text: "binding",
        sig: walletSig,
        keyType: "ed25519",
        deviceLabel: null,
      }).deviceLabel,
    ).toBeNull();
    expect(
      DirectoryResponseSchema.parse({
        devices: [
          {
            deviceId: "0123456789abcdef",
            binding: { text: "t", sig: walletSig, keyType: "ed25519" },
            hcs: { topicId: "0.0.9", sequence: 1, consensusTimestamp: "1.000000000" },
            status: "active",
            deviceLabel: "Chrome on Windows · Los Angeles, US",
          },
        ],
        inboxTopics: {},
      }).devices[0]?.deviceLabel,
    ).toBe("Chrome on Windows · Los Angeles, US");
  });
});
