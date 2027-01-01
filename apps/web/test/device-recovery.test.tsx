import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import {
  EnvelopeKind,
  buildRevocationText,
  decodeBase64Url,
  decodeEnvelope,
  decodeKeyRevokeBody,
  deriveDeviceId,
  deviceRevokeSigningBytes,
  encodeBase64Url,
  encodeEnvelope,
  encodeKeyRevokeBody,
  parseRevocationText,
} from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService, type ChatService } from "../src/lib/chat-service.js";
import { DeviceLoadError, loadDevice } from "../src/lib/device-keys.js";
import { isDeviceLoadFailed, setDeviceLoadFailed } from "../src/lib/device-load-status.js";
import type { DirectorySnapshotDevice } from "../src/lib/directory.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { useSession } from "../src/state/session.js";
import { createFakeV1 } from "./fake-v1.js";

const runtime = vi.hoisted(() => ({ chat: null as unknown as ChatService }));
vi.mock("../src/components/RuntimeProvider.js", () => ({ useRuntime: () => runtime }));
import { DeviceUnlockRetryBanner } from "../src/components/DeviceUnlockRetryBanner.js";

const A = "0.0.100" as const;
const B = "0.0.200" as const;
const services: ChatService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.disconnect();
  vi.restoreAllMocks();
  setDeviceLoadFailed(A, false);
  setDeviceLoadFailed(B, false);
  useSession.getState().setSession(null);
});

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function fixture(options: { candidates?: boolean } = {}) {
  await import("../src/polyfills.js");
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const keys = { [A]: PrivateKey.generateED25519(), [B]: PrivateKey.generateED25519() };
  const fake = createFakeV1();
  const stores = new Map<string, KeyStore>();
  const store = (name: string) => {
    let value = stores.get(name);
    if (!value) {
      value = memoryKeyStore();
      stores.set(name, value);
    }
    return value;
  };
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      const key = keys[accountId as typeof A | typeof B];
      return key
        ? { accountId, tinybars: 0n, hbar: "0", keyType: "ED25519", keyHex: key.publicKey.toStringRaw() }
        : null;
    },
    async getMessages() { return []; },
    async getTransaction() { return null; },
  };
  const state = {
    directoryError: false,
    override: null as null | ((rows: DirectorySnapshotDevice[]) => DirectorySnapshotDevice[]),
    replacements: [] as string[],
  };
  const directory = async (account: string): Promise<DirectorySnapshotDevice[]> => {
    const response = await fake.fetch("https://gram.test/v1/directory/" + account);
    return ((await response.json()) as { devices: DirectorySnapshotDevice[] }).devices;
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v1/directory/")) {
      if (state.directoryError) {
        return json({ error: { code: "INVALID_REQUEST", message: "revoked-device" } }, 400);
      }
      const response = await fake.fetch(request);
      const body = (await response.json()) as { devices: DirectorySnapshotDevice[] };
      body.devices = [...body.devices];
      if (state.override) body.devices = state.override(body.devices);
      return json(body);
    }
    if (url.pathname === "/v1/devices/replace-candidate") {
      const account = url.searchParams.get("account")!;
      const rows = await directory(account);
      const old = options.candidates === false ? undefined : rows.find((row) => row.status === "active");
      if (!old) return json({ deviceId: null });
      const { parseBindingText } = await import("@gram/protocol");
      return json({
        deviceId: old.deviceId,
        deviceSigningKeyHex: parseBindingText(old.binding.text)!.deviceSigningKeyHex,
      });
    }
    if (url.pathname === "/v1/devices/register") {
      const body = (await request.clone().json()) as { replaceRevokeEnvelope?: string };
      if (body.replaceRevokeEnvelope) {
        const response = await fake.fetch(request);
        if (response.ok) {
          state.replacements.push(body.replaceRevokeEnvelope);
          await fake.fetch("https://gram.test/v1/devices/revoke", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ envelope: body.replaceRevokeEnvelope }),
          });
        }
        return response;
      }
    }
    return fake.fetch(request);
  };

  const signatures: { account: string; text: string }[] = [];
  let signingHook: null | ((account: string, text: string) => Promise<"reject" | "wrong" | void> | "reject" | "wrong" | void) = null;
  const sign = (account: typeof A | typeof B, text: string, wrong = false) => {
    const key = wrong ? PrivateKey.generateED25519() : keys[account];
    const prefix = new TextEncoder().encode("\x19Hedera Signed Message:\n" + text.length + text);
    return { signatureMapB64url: encodeBase64Url(key.sign(prefix)) };
  };
  const wallet = (account: typeof A | typeof B = A) =>
    createMemorySession({
      accountId: account,
      signMessage: async (text) => {
        signatures.push({ account, text });
        const result = await signingHook?.(account, text);
        if (result === "reject") throw new Error("user rejected");
        return sign(account, text, result === "wrong");
      },
    });
  const service = (api = true) => {
    const chat = createChatService(
      mirror,
      "0.0.77",
      store,
      undefined,
      api ? { apiUrl: "https://gram.test", fetch: fetchImpl } : { apiUrl: null },
    );
    services.push(chat);
    return chat;
  };
  const deviceStore = (account: string = A) => store(account + ":device");
  return {
    fake, store, deviceStore, service, wallet, sign, state, directory, signatures,
    setSigningHook(hook: typeof signingHook) { signingHook = hook; },
  };
}

function revokeText(deviceId: string, keyHex: string) {
  return buildRevocationText({
    network: "mainnet",
    account: A,
    deviceId,
    deviceSigningKeyHex: keyHex,
    dirTopic: "0.0.77",
    issuedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    nonce: "33".repeat(16),
  });
}

function revokeEnvelope(body: Parameters<typeof encodeKeyRevokeBody>[0]) {
  return encodeBase64Url(
    encodeEnvelope({ ver: 1, kind: EnvelopeKind.KEY_REVOKE, offchain: false, body: new Uint8Array(encodeKeyRevokeBody(body)) }),
  );
}

async function corruptStart(f: Awaited<ReturnType<typeof fixture>>, api = true) {
  const first = f.service(api);
  await first.ensureReady(f.wallet(A));
  const original = await loadDevice(f.deviceStore(), A);
  first.disconnect();
  const corrupt = new Uint8Array([1, 2, 3, 4]);
  await f.deviceStore().put("device-secret", corrupt);
  const chat = f.service(api);
  await expect(chat.ensureReady(f.wallet(A))).rejects.toBeInstanceOf(DeviceLoadError);
  return { chat, original: original!, corrupt };
}

describe("explicit reset of an unreadable device", () => {
  it("requires confirmation and a wallet signature, then revokes and replaces the old installation", async () => {
    const f = await fixture();
    const { chat, original, corrupt } = await corruptStart(f);
    runtime.chat = chat;
    useSession.getState().setSession(f.wallet(A));
    f.signatures.length = 0;

    render(<DeviceUnlockRetryBanner />);
    await act(async () => {
      await chat.ensureReady(f.wallet(A)).catch(() => undefined);
    });
    expect(f.signatures).toHaveLength(0);
    expect(await f.deviceStore().get("device-secret")).toEqual(corrupt);

    fireEvent.click(screen.getByRole("button", { name: "Reset this device" }));
    expect(screen.getByText(/This device will lose access to past\s+encrypted messages/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(f.signatures).toHaveLength(0);
    expect(await f.deviceStore().get("device-secret")).toEqual(corrupt);

    const storedAtSigning: (Uint8Array | undefined)[] = [];
    f.setSigningHook(async (_account, text) => {
      if (text.startsWith("Gram: reset this device")) {
        storedAtSigning.push(await f.deviceStore().get("device-secret"));
      }
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset this device" }));
    fireEvent.click(screen.getByRole("button", { name: "Sign and reset" }));
    await waitFor(() => expect(screen.queryByTestId("device-unlock-retry")).toBeNull());
    await waitFor(() => expect(f.state.replacements).toHaveLength(1));

    expect(storedAtSigning).toEqual([corrupt]);
    const fresh = await loadDevice(f.deviceStore(), A);
    expect(fresh).not.toBeNull();
    expect(fresh!.material.deviceId).not.toBe(original.material.deviceId);
    const decoded = decodeEnvelope(decodeBase64Url(f.state.replacements[0]!)!)!;
    const body = decodeKeyRevokeBody(decoded.body)!;
    expect(body.by).toBe("wallet");
    expect(parseRevocationText(body.text)?.deviceId).toBe(original.material.deviceId);
    const rows = await f.directory(A);
    expect(rows.find((row) => row.deviceId === original.material.deviceId)?.status).toBe("revoked");
    expect(rows.find((row) => row.deviceId === fresh!.material.deviceId)?.status).toBe("active");
  });

  it.each(["reject", "wrong"] as const)("keeps the stored record when wallet authorization is %s", async (mode) => {
    const f = await fixture();
    const { chat, corrupt } = await corruptStart(f);
    const wrap = await f.deviceStore().getKey("mls-wrap-key");
    f.setSigningHook((_account, text) => text.startsWith("Gram: reset this device") ? mode : undefined);
    await expect(chat.resetDevice!(f.wallet(A), { confirmed: true })).rejects.toThrow(/not reset/);
    expect(await f.deviceStore().get("device-secret")).toEqual(corrupt);
    expect(await f.deviceStore().getKey("mls-wrap-key")).toBe(wrap);
    expect(isDeviceLoadFailed(A)).toBe(true);
  });

  it("doesn't reset when the account changes while the wallet is signing", async () => {
    const f = await fixture();
    const { chat, corrupt } = await corruptStart(f, false);
    let release!: () => void;
    let started!: () => void;
    const signing = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    f.setSigningHook(async (_account, text) => {
      if (text.startsWith("Gram: reset this device")) {
        started();
        await gate;
      }
    });
    const resetting = chat.resetDevice!(f.wallet(A), { confirmed: true });
    await signing;
    await chat.ensureReady(f.wallet(B));
    const b = chat.currentDeviceId();
    release();
    await expect(resetting).rejects.toThrow(/active account changed/);
    expect(await f.deviceStore(A).get("device-secret")).toEqual(corrupt);
    expect(chat.currentDeviceId()).toBe(b);
  });

  it("resets without a previous installation and refuses to reset a working device", async () => {
    const f = await fixture({ candidates: false });
    const chat = f.service();
    await chat.ensureReady(f.wallet(A));
    const before = await f.deviceStore().get("device-secret");
    f.signatures.length = 0;
    await expect(chat.resetDevice!(f.wallet(A), { confirmed: true })).rejects.toThrow(/doesn't need/);
    expect(f.signatures).toHaveLength(0);
    expect(await f.deviceStore().get("device-secret")).toEqual(before);
    chat.disconnect();

    await f.deviceStore().del("mls-wrap-key");
    const next = f.service();
    await expect(next.ensureReady(f.wallet(A))).rejects.toBeInstanceOf(DeviceLoadError);
    await next.resetDevice!(f.wallet(A), { confirmed: true });
    expect(await loadDevice(f.deviceStore(), A)).not.toBeNull();
    expect(next.currentDeviceId()).not.toBeNull();
    expect(f.state.replacements).toHaveLength(0);
  });

  it("doesn't register the new device until the old installation's revocation is signed", async () => {
    const f = await fixture();
    const { chat, original } = await corruptStart(f);
    f.setSigningHook((_account, text) => parseRevocationText(text) ? "reject" : undefined);
    await expect(chat.resetDevice!(f.wallet(A), { confirmed: true })).rejects.toThrow();
    let rows = await f.directory(A);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deviceId).toBe(original.material.deviceId);
    expect(rows[0]?.status).toBe("active");

    f.setSigningHook(null);
    await chat.ensureReady(f.wallet(A), { explicitDeviceLink: true });
    rows = await f.directory(A);
    expect(rows.find((row) => row.deviceId === original.material.deviceId)?.status).toBe("revoked");
    expect(f.state.replacements).toHaveLength(1);
  });
});

describe("direct account switch", () => {
  it.each([true, false])("clears the previous device before loading the next account (next load fails: %s)", async (fails) => {
    const f = await fixture();
    const chat = f.service(false);
    await chat.ensureReady(f.wallet(B));
    const previous = chat.currentDeviceId();
    expect(previous).not.toBeNull();
    const bRecord = await f.deviceStore(B).get("device-secret");

    if (fails) await f.deviceStore(A).put("device-secret", new Uint8Array([1, 2, 3]));
    const target = f.deviceStore(A);
    const originalGet = target.get.bind(target);
    let observed: { duringLoad: boolean; id: string | null } | null = null;
    vi.spyOn(target, "get").mockImplementation(async (key) => {
      if (key === "device-secret" && !observed) observed = { duringLoad: true, id: chat.currentDeviceId() };
      return originalGet(key);
    });

    if (fails) {
      await expect(chat.ensureReady(f.wallet(A))).rejects.toBeInstanceOf(DeviceLoadError);
      expect(chat.currentDeviceId()).toBeNull();
      await expect(chat.openSelf()).rejects.toThrow();
      expect(await target.get("device-secret")).not.toBeUndefined();
    } else {
      await chat.ensureReady(f.wallet(A));
      expect(chat.currentDeviceId()).not.toBe(previous);
      expect(chat.currentDeviceId()).toBe((await loadDevice(target, A))!.material.deviceId);
    }
    expect(observed).toEqual({ duringLoad: true, id: null });
    await chat.ensureReady(f.wallet(B));
    expect(chat.currentDeviceId()).toBe(previous);
    expect(await f.deviceStore(B).get("device-secret")).toEqual(bRecord);
  });

  it("keeps the new account when an earlier account's load finishes late", async () => {
    const f = await fixture();
    const chat = f.service(false);
    await chat.ensureReady(f.wallet(A));
    chat.disconnect();
    await chat.ensureReady(f.wallet(B));

    const aStore = f.deviceStore(A);
    const get = aStore.get.bind(aStore);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { started = resolve; });
    let blocked = false;
    vi.spyOn(aStore, "get").mockImplementation(async (key) => {
      if (key === "device-secret" && !blocked) {
        blocked = true;
        started();
        await gate;
        throw new Error("late storage failure");
      }
      return get(key);
    });
    const switching = chat.ensureReady(f.wallet(A));
    await reached;
    await chat.ensureReady(f.wallet(B));
    const b = chat.currentDeviceId();
    release();
    await switching.catch(() => undefined);
    expect(b).not.toBeNull();
    expect(chat.currentDeviceId()).toBe(b);
    expect(isDeviceLoadFailed(A)).toBe(false);
  });
});

describe("replacement of a revoked device", () => {
  async function setup() {
    const f = await fixture({ candidates: false });
    const first = f.service();
    await first.ensureReady(f.wallet());
    const original = (await loadDevice(f.deviceStore(), A))!;
    first.disconnect();
    return { f, original, before: await f.deviceStore().get("device-secret") };
  }

  it.each(["wallet", "device"] as const)("replaces the device after a valid %s-signed revocation", async (by) => {
    const { f, original } = await setup();
    const row = (await f.directory(A))[0]!;
    const { parseBindingText } = await import("@gram/protocol");
    const text = revokeText(row.deviceId, parseBindingText(row.binding.text)!.deviceSigningKeyHex);
    const envelope =
      by === "wallet"
        ? revokeEnvelope({ v: 1, by: "wallet", kt: "ed25519", text, sig: f.sign(A, text).signatureMapB64url })
        : revokeEnvelope({
            v: 1,
            by: "device",
            signerDeviceId: row.deviceId,
            text,
            sig: encodeBase64Url(
              await original.suite.signature.sign(original.privatePackage.signaturePrivateKey, deviceRevokeSigningBytes(text)),
            ),
          });
    await f.fake.fetch("https://gram.test/v1/devices/revoke", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope }),
    });
    const chat = f.service();
    await chat.ensureReady(f.wallet());
    const fresh = await loadDevice(f.deviceStore(), A);
    expect(fresh!.material.deviceId).not.toBe(original.material.deviceId);
    expect(chat.currentDeviceId()).toBe(fresh!.material.deviceId);
  });

  it.each(["missing", "forged", "different device"] as const)("keeps the device when the revocation is %s", async (mode) => {
    const { f, original, before } = await setup();
    const { parseBindingText } = await import("@gram/protocol");
    f.state.override = (rows) =>
      rows.map((row) => {
        if (row.deviceId !== original.material.deviceId) return row;
        if (mode === "missing") return { ...row, status: "revoked" as const };
        const keyHex = parseBindingText(row.binding.text)!.deviceSigningKeyHex;
        const otherKey = "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
        const text = mode === "different device"
          ? revokeText(deriveDeviceId(Uint8Array.from(otherKey.match(/../g)!.map((b) => parseInt(b, 16)))), otherKey)
          : revokeText(row.deviceId, keyHex);
        return {
          ...row,
          status: "revoked" as const,
          revocation: {
            envelope: revokeEnvelope({
              v: 1, by: "wallet", kt: "ed25519", text,
              sig: f.sign(A, text, mode === "forged").signatureMapB64url,
            }),
            hcs: {
              topicId: "0.0.77",
              sequence: row.hcs.sequence + 100,
              consensusTimestamp: Math.floor(Date.now() / 1000) + ".000000000",
            },
          },
        };
      });
    const chat = f.service();
    await expect(chat.ensureReady(f.wallet())).rejects.toThrow(/Couldn't verify this device's revocation/);
    expect(await f.deviceStore().get("device-secret")).toEqual(before);
  });

  it("doesn't replace the device because an API error message contains revoked-device", async () => {
    const { f, before } = await setup();
    f.state.directoryError = true;
    const chat = f.service();
    await expect(chat.ensureReady(f.wallet())).rejects.toThrow();
    expect(await f.deviceStore().get("device-secret")).toEqual(before);
  });
});
