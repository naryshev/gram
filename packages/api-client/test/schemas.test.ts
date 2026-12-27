import { encodeBase64Url } from "@gram/protocol";
import { describe, expect, it } from "vitest";
import {
  AuthChallengeRequestSchema,
  AuthTokenRequestSchema,
  DmsCreateRequestSchema,
  ErrorBodySchema,
  DirectoryResponseSchema,
  ExploreWalletLookupResponseSchema,
  ExploreWalletsQuerySchema,
  ExploreWalletsResponseSchema,
  KeyPackagesClaimBatchRequestSchema,
  NetworkSchema,
  PushPayloadSchema,
  TopicsMessagesPostRequestSchema,
  WsServerEventSchema,
} from "../src/index.js";

const devicePk = encodeBase64Url(new Uint8Array(32));
const sig = encodeBase64Url(new Uint8Array(64));
const nonce = encodeBase64Url(new Uint8Array(16));

describe("auth schemas", () => {
  it("accepts a well-formed challenge and token request", () => {
    expect(AuthChallengeRequestSchema.parse({ account: "0.0.1", devicePk }).account).toBe("0.0.1");
    expect(AuthTokenRequestSchema.parse({ account: "0.0.1", devicePk, nonce, sig }).nonce).toBe(
      nonce,
    );
  });

  it("rejects a 0x account on challenge and token", () => {
    expect(
      AuthChallengeRequestSchema.safeParse({
        account: "0x0000000000000000000000000000000000000001",
        devicePk,
      }).success,
    ).toBe(false);
    expect(
      AuthTokenRequestSchema.safeParse({
        account: "0xabc",
        devicePk,
        nonce,
        sig,
      }).success,
    ).toBe(false);
  });
});

describe("relay and claim-batch schemas", () => {
  it("rejects a 0x DM peer and a padded envelope", () => {
    expect(DmsCreateRequestSchema.safeParse({ peer: "0x1" }).success).toBe(false);
    expect(DmsCreateRequestSchema.parse({ peer: "0.0.2" }).peer).toBe("0.0.2");
    expect(TopicsMessagesPostRequestSchema.safeParse({ envelope: "abc=" }).success).toBe(false);
  });

  it("caps claim-batch at 100 accounts", () => {
    const accounts = Array.from({ length: 101 }, (_, i) => `0.0.${i + 1}`);
    expect(KeyPackagesClaimBatchRequestSchema.safeParse({ accounts }).success).toBe(false);
    expect(
      KeyPackagesClaimBatchRequestSchema.parse({ accounts: accounts.slice(0, 100) }).accounts,
    ).toHaveLength(100);
  });
});

describe("errors, push, websocket", () => {
  it("parses the spec error envelope", () => {
    expect(
      ErrorBodySchema.parse({ error: { code: "INVALID_ACCOUNT", message: "bad account" } }).error
        .code,
    ).toBe("INVALID_ACCOUNT");
  });

  it("keeps directory identity on 0.0.x and rejects profile metadata", () => {
    expect(NetworkSchema.parse("mainnet")).toBe("mainnet");
    expect(NetworkSchema.safeParse("testnet").success).toBe(false);
    expect(
      DirectoryResponseSchema.safeParse({
        devices: [],
        inboxTopics: {},
        displayName: "alice",
      }).success,
    ).toBe(false);
    expect(DirectoryResponseSchema.parse({ devices: [], inboxTopics: {} }).devices).toEqual([]);
  });

  it("parses explore wallet queries and keeps directory identity separate", () => {
    expect(ExploreWalletsQuerySchema.parse({}).limit).toBe(25);
    expect(ExploreWalletsQuerySchema.parse({ filter: "on_gram", limit: "10" }).limit).toBe(10);
    expect(ExploreWalletsQuerySchema.safeParse({ tokenId: "0x1" }).success).toBe(false);
    expect(
      ExploreWalletsResponseSchema.parse({
        items: [
          {
            account: "0.0.1",
            onGram: true,
            handle: "alice.hbar",
            avatarUrl: null,
            hbarBalanceTinybar: "9007199254740993",
            nftTokenIds: ["0.0.9"],
            lastActiveAt: null,
            indexedAt: "2026-12-27T00:00:00.000Z",
          },
        ],
        nextCursor: null,
      }).items[0]?.hbarBalanceTinybar,
    ).toBe("9007199254740993");
    expect(
      ExploreWalletLookupResponseSchema.safeParse({
        wallet: {
          account: "0.0.1",
          onGram: false,
          handle: null,
          avatarUrl: null,
          hbarBalanceTinybar: "1",
          nftTokenIds: [],
          lastActiveAt: null,
          indexedAt: "2026-12-27T00:00:00.000Z",
        },
        displayName: "nope",
      }).success,
    ).toBe(false);
  });

  it("accepts the constant push payload and WS events", () => {
    expect(PushPayloadSchema.parse({ t: "n" })).toEqual({ t: "n" });
    expect(
      WsServerEventSchema.parse({
        type: "msg",
        topicId: "0.0.9",
        firstSeq: 1,
        lastSeq: 1,
        consensusTimestamp: "1234567890.000000001",
        payload: encodeBase64Url(new Uint8Array([1, 2, 3])),
      }).type,
    ).toBe("msg");
  });
});
