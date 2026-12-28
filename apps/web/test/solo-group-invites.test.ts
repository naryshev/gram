import { describe, expect, it } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { EVM_ACCOUNT_MESSAGE } from "../src/lib/account.js";
import { createChatService } from "../src/lib/chat-service.js";
import { parseMemberAccounts } from "../src/lib/groups.js";
import {
  GROUP_INVITE_TTL_MS,
  createGroupInviteRecord,
  inviteExpiryCopy,
  isInviteExpired,
  redeemGroupInviteRecord,
} from "../src/lib/group-invites.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { listInvites } from "../src/lib/servers.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

function sharedStores(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

const accountKeys = new Map<string, string>();

function createFakeLedger() {
  const topics = new Map<string, Array<{ payload: Uint8Array; consensusTimestamp: string }>>();
  const entities = new Map<string, string>();
  let nextTopic = 8000;
  let nextTx = 1;
  let clock = 0;
  const ledger = {
    mirror: null as unknown as MirrorClient,
    async execute(accountId: string, bytes: Uint8Array) {
      const { TopicCreateTransaction, TopicMessageSubmitTransaction, Transaction } =
        await import("@hiero-ledger/sdk");
      const tx = Transaction.fromBytes(new Uint8Array(bytes));
      const transactionId = `${accountId}@${1_700_000_000 + nextTx}.00000000${nextTx}`;
      nextTx += 1;
      if (tx instanceof TopicCreateTransaction) {
        const topicId = `0.0.${nextTopic++}`;
        topics.set(topicId, []);
        entities.set(transactionId, topicId);
      } else if (tx instanceof TopicMessageSubmitTransaction) {
        const topicId = tx.topicId?.toString() ?? "";
        const message = tx.message;
        const payload = message instanceof Uint8Array ? message : new Uint8Array(message ?? []);
        const list = topics.get(topicId) ?? [];
        clock += 1;
        list.push({
          payload,
          consensusTimestamp: `${Math.floor(Date.now() / 1000)}.${String(clock).padStart(9, "0")}`,
        });
        topics.set(topicId, list);
      }
      return { transactionId };
    },
  };
  ledger.mirror = {
    async getAccount(accountId) {
      const keyHex = accountKeys.get(accountId);
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages(topicId, options = {}) {
      const rows = topics.get(topicId) ?? [];
      const after = options.afterSequence ?? 0;
      return rows.flatMap((row, index) => {
        const sequence = index + 1;
        if (sequence <= after) return [];
        return [
          {
            topicId,
            firstSeq: sequence,
            lastSeq: sequence,
            consensusTimestamp: row.consensusTimestamp,
            payload: row.payload,
          },
        ];
      });
    },
    async getTransaction(transactionId) {
      const entityId = entities.get(transactionId) ?? null;
      if (!entityId) return null;
      return {
        transactionId,
        entityId,
        consensusTimestamp: `${Math.floor(Date.now() / 1000)}.000000000`,
        result: "SUCCESS",
        transfers: [],
      };
    },
  };
  return ledger;
}

async function walletSession(accountId: string, ledger: ReturnType<typeof createFakeLedger>) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  accountKeys.set(accountId, wallet.publicKey.toStringRaw());
  return createMemorySession({
    accountId,
    signMessage: async (text) => {
      const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
      return { signatureMapB64url: encodeBase64Url(wallet.sign(prefix)) };
    },
    executeTransaction: async (bytes) => ledger.execute(accountId, bytes),
  });
}

describe("solo group creation and 3-day invites", () => {
  it("allows creating a group with 0 other members", () => {
    expect(parseMemberAccounts([], "0.0.1")).toEqual({ ok: true, members: [] });
    expect(parseMemberAccounts(["0.0.1"], "0.0.1")).toEqual({ ok: true, members: [] });
  });

  it("creates a solo group by sending the creator in the members array", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const chat = createChatService(
      ledger.mirror,
      "0.0.77",
      sharedStores(),
      undefined,
      apiChatOptions(fake),
    );
    await chat.ensureReady(alice);
    const group = await chat.createGroup("Just me", []);
    expect(group.members).toEqual(["0.0.100"]);
    expect(group.owner).toBe("0.0.100");
    expect(group.name).toBe("Just me");
    expect(chat.listGroups().some((item) => item.id === group.id)).toBe(true);
  });

  it("generates a 3-day group invite link and rejects it after expiry", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const chat = createChatService(
      ledger.mirror,
      "0.0.77",
      sharedStores(),
      undefined,
      apiChatOptions(fake),
    );
    await chat.ensureReady(alice);
    const group = await chat.createGroup("Later", []);
    const created = await chat.createGroupInvite(group.id);
    expect(created.url).toBe(`https://app.usegram.app/i/${created.invite.code}`);
    const ttl = Date.parse(created.invite.expiresAt) - Date.parse(created.invite.createdAt);
    expect(ttl).toBeGreaterThan(GROUP_INVITE_TTL_MS - 5_000);
    expect(ttl).toBeLessThanOrEqual(GROUP_INVITE_TTL_MS + 5_000);
    expect(inviteExpiryCopy(created.invite.expiresAt)).toMatch(/Expires in 3 days/);
    expect(isInviteExpired(created.invite.expiresAt)).toBe(false);

    const expired = createGroupInviteRecord(group.id, "0.0.100", {
      now: Date.now() - GROUP_INVITE_TTL_MS - 1_000,
    });
    expect(isInviteExpired(expired.expiresAt)).toBe(true);
    expect(redeemGroupInviteRecord(expired.code, "0.0.200").status).toBe("expired");
  });

  it("treats HTTP 410 invite lookups as expired even when the local store is empty", async () => {
    const code = "expiredremoteinvite01";
    const chat = createChatService(
      {
        async getAccount() {
          return null;
        },
        async getMessages() {
          return [];
        },
        async getTransaction() {
          return null;
        },
      },
      "0.0.77",
      sharedStores(),
      undefined,
      {
        apiUrl: "https://gram.test",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === `/v1/invites/${code}`) {
            return new Response(
              JSON.stringify({ error: { code: "INVITE_EXPIRED", message: "Invite link expired" } }),
              { status: 410, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("null", { status: 404 });
        },
      },
    );
    expect(chat.lookupInvite(code)).toBeNull();
    const remote = await chat.lookupInviteRemote(code);
    expect(remote).not.toBeNull();
    expect(isInviteExpired(remote!.expiresAt)).toBe(true);
  });

  it("does not mint a local-only group invite after an explicit API error", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const chat = createChatService(ledger.mirror, "0.0.77", sharedStores(), undefined, {
      apiUrl: "https://gram.test",
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === "POST" && new URL(request.url).pathname === "/v1/invites") {
          return new Response(
            JSON.stringify({
              error: {
                code: "FORBIDDEN",
                message: "only conversation owners or admins may create invites",
              },
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }
        return fake.fetch(input, init);
      },
    });
    await chat.ensureReady(alice);
    const group = await chat.createGroup("Crew", []);
    await expect(chat.createGroupInvite(group.id)).rejects.toThrow(
      /owners or admins|FORBIDDEN|403/i,
    );
    expect(listInvites()).toEqual([]);
  });

  it("rejects a 0x account when adding a group member", async () => {
    const fake = createFakeV1();
    const ledger = createFakeLedger();
    const alice = await walletSession("0.0.100", ledger);
    const chat = createChatService(
      ledger.mirror,
      "0.0.77",
      sharedStores(),
      undefined,
      apiChatOptions(fake),
    );
    await chat.ensureReady(alice);
    const group = await chat.createGroup("Crew", []);
    await expect(
      chat.addGroupMembers(group.id, ["0x52908400098527886E0F7030069857D2E4169EE7"]),
    ).rejects.toThrow(EVM_ACCOUNT_MESSAGE);
  });
});
