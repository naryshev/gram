import { describe, expect, it, vi } from "vitest";
import {
  EVM_ADDRESS_MESSAGE,
  LedgerError,
  MAINNET_MIRROR_BASE,
  createMirrorReader,
} from "../src/index.js";
import { encodeBase64 } from "../src/bytes.js";

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("MirrorReader", () => {
  it("reads ED25519 and ECDSA keys and maps KeyList / ProtobufEncoded to UNSUPPORTED", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url.startsWith(`${MAINNET_MIRROR_BASE}/accounts/`)).toBe(true);
      if (url.endsWith("/0.0.10")) {
        return jsonResponse({ key: { _type: "ED25519", key: "aa".repeat(32) } });
      }
      if (url.endsWith("/0.0.11")) {
        return jsonResponse({ key: { _type: "ECDSA_SECP256K1", key: "02" + "bb".repeat(32) } });
      }
      if (url.endsWith("/0.0.12")) {
        return jsonResponse({ key: { _type: "ProtobufEncoded", key: "2add01" } });
      }
      return jsonResponse({ key: null });
    });
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(mirror.getAccountKey("0.0.10")).resolves.toEqual({
      type: "ED25519",
      keyHex: "aa".repeat(32),
    });
    await expect(mirror.getAccountKey("0.0.11")).resolves.toMatchObject({
      type: "ECDSA_SECP256K1",
    });
    await expect(mirror.getAccountKey("0.0.12")).resolves.toEqual({ type: "UNSUPPORTED" });
    await expect(mirror.getAccountKey("0.0.13")).resolves.toEqual({ type: "UNSUPPORTED" });
  });

  it("rejects 0x accounts and topics before any request", async () => {
    const fetchImpl = vi.fn();
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(
      mirror.getAccountKey("0x0000000000000000000000000000000000000001"),
    ).rejects.toThrow(EVM_ADDRESS_MESSAGE);
    await expect(mirror.getMessages("0xabc", {})).rejects.toThrow(EVM_ADDRESS_MESSAGE);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("paginates via links.next and reassembles interleaved chunks", async () => {
    const page1 = {
      messages: [
        {
          consensus_timestamp: "1.000000002",
          message: encodeBase64(new TextEncoder().encode("A1")),
          sequence_number: 2,
          payer_account_id: "0.0.2",
          chunk_info: { initial_transaction_id: "tx-a", number: 1, total: 2 },
        },
        {
          consensus_timestamp: "1.000000003",
          message: encodeBase64(new TextEncoder().encode("B")),
          sequence_number: 3,
          chunk_info: { initial_transaction_id: "tx-b", number: 1, total: 1 },
        },
      ],
      links: { next: "/api/v1/topics/0.0.50/messages?order=asc&limit=2&sequencenumber=gt:3" },
    };
    const page2 = {
      messages: [
        {
          consensus_timestamp: "1.000000004",
          message: encodeBase64(new TextEncoder().encode("A2")),
          sequence_number: 4,
          chunk_info: { initial_transaction_id: "tx-a", number: 2, total: 2 },
        },
      ],
      links: { next: null },
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("sequencenumber=gt:3")) return jsonResponse(page2);
      return jsonResponse(page1);
    });
    const mirror = createMirrorReader({
      fetch: fetchImpl as unknown as typeof fetch,
      baseUrl: MAINNET_MIRROR_BASE,
    });
    const messages = await mirror.getMessages("0.0.50", {});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain(
      `${MAINNET_MIRROR_BASE}/topics/0.0.50/messages`,
    );
    const a = messages.find((message) => message.lastSeq === 4);
    expect(a).toBeDefined();
    expect(a?.firstSeq).toBe(2);
    expect((a?.lastSeq ?? 0) - (a?.firstSeq ?? 0) + 1).not.toBe(2);
    expect(new TextDecoder().decode(a?.payload)).toBe("A1A2");
    expect(messages.map((message) => message.lastSeq)).toEqual([3, 4]);
  });

  it("retries 429 with backoff and then succeeds", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls < 3) return jsonResponse({ error: "slow down" }, 429, { "retry-after": "0" });
      return jsonResponse({ key: { _type: "ED25519", key: "cc" } });
    });
    const mirror = createMirrorReader({
      fetch: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(mirror.getAccountKey("0.0.10")).resolves.toEqual({
      type: "ED25519",
      keyHex: "cc",
    });
    expect(calls).toBe(3);
    expect(sleeps.length).toBe(2);
  });

  it("rejects a links.next URL that leaves the mirror origin", async () => {
    const requested: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return jsonResponse({
        messages: [
          {
            consensus_timestamp: "1.0",
            message: "YQ==",
            sequence_number: 1,
          },
        ],
        links: { next: "https://attacker.example/exfil?x=1" },
      });
    });
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(mirror.getChunks("0.0.50")).rejects.toMatchObject({ code: "mirror" });
    expect(requested).toHaveLength(1);
    expect(requested.join("\n")).not.toContain("attacker.example");
  });

  it("stops paginating once options.limit chunks or messages are collected", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("sequencenumber=gt:2")) {
        return jsonResponse({
          messages: [
            { consensus_timestamp: "1.3", message: "Yw==", sequence_number: 3 },
            { consensus_timestamp: "1.4", message: "ZA==", sequence_number: 4 },
          ],
          links: { next: null },
        });
      }
      return jsonResponse({
        messages: [
          { consensus_timestamp: "1.1", message: "YQ==", sequence_number: 1 },
          { consensus_timestamp: "1.2", message: "Yg==", sequence_number: 2 },
        ],
        links: { next: "/api/v1/topics/0.0.50/messages?sequencenumber=gt:2" },
      });
    });
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    const chunks = await mirror.getChunks("0.0.50", { limit: 2 });
    expect(chunks.map((chunk) => chunk.sequenceNumber)).toEqual([1, 2]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    fetchImpl.mockClear();
    const messages = await mirror.getMessages("0.0.50", { limit: 2 });
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.lastSeq)).toEqual([1, 2]);
  });

  it("returns UNSUPPORTED for a missing account and retries 503", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/accounts/0.0.404")) return jsonResponse({ error: "missing" }, 404);
      calls += 1;
      if (calls === 1) return jsonResponse({ error: "unavailable" }, 503);
      return jsonResponse({ key: { _type: "ED25519", key: "dd" } });
    });
    const mirror = createMirrorReader({
      fetch: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    await expect(mirror.getAccountKey("0.0.404")).resolves.toEqual({ type: "UNSUPPORTED" });
    await expect(mirror.getAccountKey("0.0.10")).resolves.toEqual({
      type: "ED25519",
      keyHex: "dd",
    });
    expect(sleeps.length).toBe(1);
  });

  it("falls back to seq:N when initial_transaction_id object fields are missing", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        messages: [
          {
            consensus_timestamp: "1.1",
            message: "YQ==",
            sequence_number: 1,
            chunk_info: { initial_transaction_id: {}, number: 1, total: 1 },
          },
          {
            consensus_timestamp: "1.2",
            message: "Yg==",
            sequence_number: 2,
            chunk_info: { initial_transaction_id: {}, number: 1, total: 1 },
          },
        ],
        links: { next: null },
      }),
    );
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    const messages = await mirror.getMessages("0.0.50", {});
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.lastSeq)).toEqual([1, 2]);
  });

  it("rejects a sequence number that is not a safe integer", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        `{"messages":[{"consensus_timestamp":"1.0","message":"YQ==","sequence_number":9007199254740993}],"links":{"next":null}}`,
      ),
    );
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(mirror.getMessages("0.0.50", {})).rejects.toBeInstanceOf(LedgerError);
    await expect(mirror.getMessages("0.0.50", {})).rejects.toMatchObject({
      code: "invalid_sequence",
    });
  });

  it("rejects a numeric sequence that JSON already parsed as unsafe", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        messages: [
          {
            consensus_timestamp: "1.0",
            message: "YQ==",
            sequence_number: 1.25,
          },
        ],
        links: { next: null },
      }),
    );
    const mirror = createMirrorReader({ fetch: fetchImpl as unknown as typeof fetch });
    await expect(mirror.getChunks("0.0.50")).rejects.toMatchObject({ code: "invalid_sequence" });
  });
});
