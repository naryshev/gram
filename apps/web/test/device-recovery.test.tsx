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
import { createChatService, UNVERIFIED_REVOCATION_MESSAGE, type ChatService } from "../src/lib/chat-service.js";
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
    revocations: [] as string[],
    directoryHook: null as null | ((account: string) => Promise<void>),
    authRequests: [] as string[],
  };
  const directory = async (account: string): Promise<DirectorySnapshotDevice[]> => {
    const response = await fake.fetch("https://gram.test/v1/directory/" + account);
    return ((await response.json()) as { devices: DirectorySnapshotDevice[] }).devices;
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/v1/auth/challenge") {
      const body = (await request.clone().json()) as { account?: string };
      state.authRequests.push(String(body.account));
    }
    if (url.pathname === "/v1/devices/revoke") {
      const body = (await request.clone().json()) as { envelope: string };
      state.revocations.push(body.envelope);
    }
    if (url.pathname.startsWith("/v1/directory/")) {
      if (state.directoryHook) await state.directoryHook(url.pathname.slice("/v1/directory/".length));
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
    expect(screen.getByText(/Past messages won't be readable on this device/)).toBeTruthy();
    expect(screen.getByText(/You'll need to be re-added to your existing groups/)).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Sign and reset" }) as HTMLButtonElement).disabled).toBe(false),
    );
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
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Sign and reset" }) as HTMLButtonElement).disabled).toBe(false),
    );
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
    await expect(chat.ensureReady(f.wallet())).rejects.toThrow(UNVERIFIED_REVOCATION_MESSAGE);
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


describe("security follow-ups for device recovery", () => {
  it("shows legacy revocation on recovery UI and resets only after wallet approval", async () => {
    const f = await fixture({ candidates: false });
    const first = f.service();
    await first.ensureReady(f.wallet());
    const original = (await loadDevice(f.deviceStore(), A))!;
    const before = await f.deviceStore().get("device-secret");
    first.disconnect();

    // Legacy server row: revoked, with no stored revocation envelope.
    f.state.override = (rows) =>
      rows.map((row) =>
        row.deviceId === original.material.deviceId ? { ...row, status: "revoked" as const } : row,
      );
    const chat = f.service();
    runtime.chat = chat;
    const wallet = f.wallet();
    useSession.getState().setSession(wallet);
    f.signatures.length = 0;
    render(<DeviceUnlockRetryBanner />);

    await act(async () => {
      await expect(chat.ensureReady(wallet, { interactiveDeviceLink: false })).rejects.toThrow(
        UNVERIFIED_REVOCATION_MESSAGE,
      );
    });
    expect(screen.getByText(UNVERIFIED_REVOCATION_MESSAGE)).toBeTruthy();
    expect(f.signatures).toHaveLength(0);
    expect(await f.deviceStore().get("device-secret")).toEqual(before);

    await act(async () => {
      await chat.ensureReady(wallet, { explicitDeviceLink: true }).catch(() => undefined);
    });
    expect(await f.deviceStore().get("device-secret")).toEqual(before);

    f.setSigningHook((_account, text) => (text.startsWith("Gram: reset this device") ? "reject" : undefined));
    await expect(chat.resetDevice!(wallet, { confirmed: true })).rejects.toThrow(/not reset/);
    expect(await f.deviceStore().get("device-secret")).toEqual(before);

    f.setSigningHook(null);
    fireEvent.click(screen.getByRole("button", { name: "Reset this device" }));
    expect(screen.getByText(/You'll need to be re-added to your existing groups/)).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Sign and reset" }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign and reset" }));
    await waitFor(() => expect(screen.queryByTestId("device-unlock-retry")).toBeNull());
    await waitFor(async () =>
      expect((await loadDevice(f.deviceStore(), A))?.material.deviceId).not.toBe(original.material.deviceId),
    );
    const approval = f.signatures.filter((entry) => entry.text.startsWith("Gram: reset this device")).at(-1)!;
    expect(approval.text).toContain("Device: " + original.material.deviceId);
    await waitFor(() => expect(chat.currentDeviceId()).not.toBe(original.material.deviceId));
  });

  it("doesn't restore the previous account's device when its binding finishes after a switch", async () => {
    const f = await fixture({ candidates: false });
    const chat = f.service();
    await chat.ensureReady(f.wallet(A));
    chat.disconnect();
    await f.deviceStore(B).put("device-secret", new Uint8Array([1, 2, 3]));

    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { started = resolve; });
    let blocked = false;
    f.state.directoryHook = async (account) => {
      if (account === A && !blocked) {
        blocked = true;
        started();
        await gate;
      }
    };
    const oldStart = chat.ensureReady(f.wallet(A));
    await reached;
    await expect(chat.ensureReady(f.wallet(B))).rejects.toBeInstanceOf(DeviceLoadError);
    release();
    await oldStart.catch(() => undefined);
    f.state.directoryHook = null;

    expect(chat.currentAccountId?.()).toBe(B);
    expect(chat.currentDeviceId()).toBeNull();
    f.state.authRequests.length = 0;
    await chat.refreshFriendRequests().catch(() => undefined);
    expect(f.state.authRequests).toEqual([]);

    f.state.revocations.length = 0;
    await chat.signOutAccount?.(B);
    expect(f.state.revocations).toEqual([]);
  });

  it("wallet-revokes a legacy device when the server returns no replacement candidate", async () => {
    const f = await fixture({ candidates: false });
    const { chat, original, corrupt } = await corruptStart(f);
    // Simulate a device created before this browser stored its public device identifier.
    localStorage.removeItem("gram-local-device:" + A);
    f.signatures.length = 0;

    f.setSigningHook((_account, text) => (parseRevocationText(text) ? "reject" : undefined));
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true, previousDeviceId: original.material.deviceId })).rejects.toThrow(/not reset/);
    expect(await f.deviceStore().get("device-secret")).toEqual(corrupt);
    expect((await f.directory(A))[0]?.status).toBe("active");

    f.setSigningHook(null);
    await chat.resetDevice!(f.wallet(), { confirmed: true, previousDeviceId: original.material.deviceId });
    const fresh = (await loadDevice(f.deviceStore(), A))!;
    const rows = await f.directory(A);
    expect(rows.find((row) => row.deviceId === original.material.deviceId)?.status).toBe("revoked");
    expect(rows.find((row) => row.deviceId === fresh.material.deviceId)?.status).toBe("active");
    const envelope = f.state.revocations.at(-1)!;
    const body = decodeKeyRevokeBody(decodeEnvelope(decodeBase64Url(envelope)!)!.body)!;
    expect(body.by).toBe("wallet");
    expect(parseRevocationText(body.text)?.deviceId).toBe(original.material.deviceId);
  });

  it("doesn't overwrite a record changed between the final check and the write", async () => {
    const f = await fixture({ candidates: false });
    const { chat } = await corruptStart(f, false);
    const store = f.deviceStore();
    const other = new Uint8Array([9, 8, 7, 6]);
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let changed = false;
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      const result = await encrypt(...args);
      if (!changed) {
        changed = true;
        await store.put("device-secret", other);
      }
      return result;
    });
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true })).rejects.toThrow(/stored device changed/);
    expect(await store.get("device-secret")).toEqual(other);
  });

  it("notifies other tabs to reload the replacement device", async () => {
    const { BroadcastChannel: NodeBroadcastChannel } = await import("node:worker_threads");
    vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
    try {
      const f = await fixture({ candidates: false });
      const first = f.service(false);
      await first.ensureReady(f.wallet());
      const firstId = first.currentDeviceId();

      // Both tabs load the same stored device.
      const second = f.service(false);
      await second.ensureReady(f.wallet());
      expect(second.currentDeviceId()).toBe(firstId);

      const third = f.service(false);
      await third.ensureReady(f.wallet(B));
      const otherAccountId = third.currentDeviceId();

      await f.deviceStore().put("device-secret", new Uint8Array([1, 2, 3]));
      await expect(first.ensureReady(f.wallet())).rejects.toBeInstanceOf(DeviceLoadError);
      await first.resetDevice!(f.wallet(), { confirmed: true });
      const fresh = (await loadDevice(f.deviceStore(), A))!.material.deviceId;
      expect(fresh).not.toBe(firstId);
      await waitFor(() => expect(second.currentDeviceId()).toBe(fresh));
      expect(first.currentDeviceId()).toBe(fresh);
      expect(third.currentDeviceId()).toBe(otherAccountId);
    } finally {
      for (const service of services.splice(0)) service.disconnect();
      vi.unstubAllGlobals();
    }
  });
});

describe("R2 device reset follow-ups", () => {
  it.each([false, true])("does not automatically revoke the only active device (installation candidate: %s)", async (candidates) => {
    const f = await fixture({ candidates });
    const { chat, original, corrupt } = await corruptStart(f);
    localStorage.removeItem("gram-local-device:" + A);
    runtime.chat = chat;
    useSession.getState().setSession(f.wallet());
    f.signatures.length = 0;
    f.state.revocations.length = 0;

    await expect(chat.resetDevice!(f.wallet(), { confirmed: true })).rejects.toThrow(/Choose the previous device/);
    expect(f.signatures).toHaveLength(0);
    expect(await f.deviceStore().get("device-secret")).toEqual(corrupt);

    render(<DeviceUnlockRetryBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Reset this device" }));
    const device = await screen.findByRole("radio", { name: new RegExp(original.material.deviceId) });
    const none = screen.getByRole("radio", { name: "None / register a new device without revoking" });
    expect((device as HTMLInputElement).checked).toBe(false);
    expect((none as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/Linked /)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Sign and reset" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(none);
    fireEvent.click(screen.getByRole("button", { name: "Sign and reset" }));
    await waitFor(() => expect(screen.queryByTestId("device-unlock-retry")).toBeNull());
    const fresh = (await loadDevice(f.deviceStore(), A))!;
    await waitFor(() => expect(chat.currentDeviceId()).toBe(fresh.material.deviceId));
    await waitFor(async () =>
      expect((await f.directory(A)).find((row) => row.deviceId === fresh.material.deviceId)?.status).toBe("active"),
    );

    const rows = await f.directory(A);
    expect(rows.find((row) => row.deviceId === original.material.deviceId)?.status).toBe("active");
    expect(f.state.revocations).toHaveLength(0);
    expect(f.state.replacements).toHaveLength(0);
    expect(f.signatures.some((entry) => parseRevocationText(entry.text))).toBe(false);
    expect(f.signatures.find((entry) => entry.text.startsWith("Gram: reset this device"))?.text).toContain(
      "Previous device: none / register a new device without revoking any device",
    );

    // Reloading must not restore automatic installation replacement.
    chat.disconnect();
    const reloaded = f.service();
    await reloaded.ensureReady(f.wallet(), { interactiveDeviceLink: false });
    expect((await f.directory(A)).find((row) => row.deviceId === original.material.deviceId)?.status).toBe("active");
    expect(f.state.revocations).toHaveLength(0);
  });

  it("signs and revokes exactly the device chosen from the account's active devices", async () => {
    const f = await fixture({ candidates: true });
    const first = f.service();
    await first.ensureReady(f.wallet());
    first.disconnect();

    // Register another independent device for the same account.
    await f.deviceStore().del("device-secret");
    await f.deviceStore().del("mls-wrap-key");
    localStorage.removeItem("gram-local-device:" + A);
    const second = f.service();
    await second.ensureReady(f.wallet());
    const secondId = second.currentDeviceId()!;
    second.disconnect();

    f.state.override = (rows) => rows.map((row) => ({ ...row, deviceLabel: row.deviceId === secondId ? "Second browser" : "First browser" }));
    await f.deviceStore().put("device-secret", new Uint8Array([1, 2, 3]));
    const chat = f.service();
    await expect(chat.ensureReady(f.wallet())).rejects.toBeInstanceOf(DeviceLoadError);
    localStorage.removeItem("gram-local-device:" + A);
    runtime.chat = chat;
    useSession.getState().setSession(f.wallet());

    // Keep registrations made while setting up the second device out of the assertions.
    const beforeRows = await f.directory(A);
    expect(beforeRows.find((row) => row.deviceId === secondId)?.status).toBe("active");

    render(<DeviceUnlockRetryBanner />);
    fireEvent.click(screen.getByRole("button", { name: "Reset this device" }));
    const selected = await screen.findByRole("radio", { name: /Second browser/ });
    expect(selected.closest("label")?.textContent).toContain(secondId);
    f.signatures.length = 0;

    await expect(chat.resetDevice!(f.wallet(), { confirmed: true, previousDeviceId: "ffffffffffffffff" })).rejects.toThrow(/not reset/);
    f.signatures.length = 0;
    f.state.replacements.length = 0;
    f.state.revocations.length = 0;
    fireEvent.click(selected);
    fireEvent.click(screen.getByRole("button", { name: "Sign and reset" }));
    await waitFor(() => expect(screen.queryByTestId("device-unlock-retry")).toBeNull());

    const approval = f.signatures.find((entry) => entry.text.startsWith("Gram: reset this device"))!;
    expect(approval.text.split("\n")).toContain("Previous device to revoke: " + secondId);
    const signedRevokes = f.signatures
      .map((entry) => parseRevocationText(entry.text))
      .filter((entry) => entry !== null);
    expect(signedRevokes.map((entry) => entry!.deviceId)).toEqual([secondId]);
    await waitFor(async () =>
      expect((await f.directory(A)).find((row) => row.deviceId === secondId)?.status).toBe("revoked"),
    );
    const revokedIds = f.state.revocations.map((envelope) => {
      const body = decodeKeyRevokeBody(decodeEnvelope(decodeBase64Url(envelope)!)!.body)!;
      return parseRevocationText(body.text)?.deviceId;
    });
    expect([...new Set(revokedIds)]).toEqual([secondId]);
    expect(f.state.replacements).toHaveLength(0);
  });

  it("clears this account's saved conversation state only after the reset commits", async () => {
    const f = await fixture({ candidates: false });
    const first = f.service();
    await first.ensureReady(f.wallet());
    const opened = await first.openSelf();
    expect(opened.topicId).toBeTruthy();
    first.disconnect();

    const savedTopic = opened.topicId!;
    const saved = f.store(A + ":" + savedTopic);
    const originalState = await saved.get("mls-state");
    expect(originalState).toBeDefined();
    const originalKey = await saved.getKey("mls-wrap-key");

    const group = f.store(A + ":0.0.99991");
    await group.put("mls-state", originalState!);
    await group.putKey("mls-wrap-key", originalKey!);
    const cursors = JSON.parse(localStorage.getItem("gram-cursors:" + A) ?? "{}") as Record<string, number>;
    cursors["0.0.99991"] = 0;
    localStorage.setItem("gram-cursors:" + A, JSON.stringify(cursors));

    const other = f.store(B + ":" + savedTopic);
    await other.put("mls-state", originalState!);
    await other.putKey("mls-wrap-key", originalKey!);

    await f.deviceStore().put("device-secret", new Uint8Array([1, 2, 3]));
    const chat = f.service();
    await expect(chat.ensureReady(f.wallet())).rejects.toBeInstanceOf(DeviceLoadError);

    const assertPreserved = async () => {
      expect(await saved.get("mls-state")).toEqual(originalState);
      expect(await saved.getKey("mls-wrap-key")).toBe(originalKey);
      expect(await group.get("mls-state")).toEqual(originalState);
    };
    f.setSigningHook((_account, text) => text.startsWith("Gram: reset this device") ? "reject" : undefined);
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true })).rejects.toThrow(/not reset/);
    await assertPreserved();

    f.setSigningHook(null);
    let checkedBeforeCommit = false;
    const deviceStore = f.deviceStore();
    const put = deviceStore.put.bind(deviceStore);
    const failing = vi.spyOn(deviceStore, "put").mockImplementation(async (key, value) => {
      if (key === "device-secret") {
        await assertPreserved();
        checkedBeforeCommit = true;
        throw new Error("storage write failed");
      }
      await put(key, value);
    });
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true })).rejects.toThrow(/storage write failed/);
    expect(checkedBeforeCommit).toBe(true);
    await assertPreserved();
    failing.mockRestore();

    let committed = false;
    vi.spyOn(deviceStore, "put").mockImplementation(async (key, value) => {
      await put(key, value);
      if (key === "device-secret") {
        await assertPreserved();
        committed = true;
      }
    });
    await chat.resetDevice!(f.wallet(), { confirmed: true });
    expect(committed).toBe(true);
    expect(await saved.get("mls-state")).toBeUndefined();
    expect(await saved.getKey("mls-wrap-key")).toBeUndefined();
    expect(await group.get("mls-state")).toBeUndefined();
    expect(await group.getKey("mls-wrap-key")).toBeUndefined();
    expect(await other.get("mls-state")).toEqual(originalState);
    expect(await other.getKey("mls-wrap-key")).toBe(originalKey);

    chat.disconnect();
    const reloaded = f.service();
    await reloaded.ensureReady(f.wallet(), { interactiveDeviceLink: false });
    expect(await saved.get("mls-state")).toBeUndefined();
  });

  it("clears this account's cached plaintext bubbles and saved notes after a committed reset", async () => {
    const f = await fixture({ candidates: false });
    const { chat } = await corruptStart(f);
    localStorage.setItem("gram-bubbles:" + A, JSON.stringify({ "0.0.9": [{ text: "cached plaintext" }] }));
    localStorage.setItem("gram-self-bubbles:" + A, JSON.stringify([{ text: "saved note" }]));
    localStorage.setItem("gram-bubbles:" + B, JSON.stringify({ "0.0.9": [{ text: "other account" }] }));
    localStorage.setItem("gram-self-bubbles:" + B, JSON.stringify([{ text: "other note" }]));

    f.setSigningHook((_account, text) => text.startsWith("Gram: reset this device") ? "reject" : undefined);
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true })).rejects.toThrow(/not reset/);
    expect(localStorage.getItem("gram-bubbles:" + A)).toContain("cached plaintext");
    expect(localStorage.getItem("gram-self-bubbles:" + A)).toContain("saved note");

    f.setSigningHook(null);
    await chat.resetDevice!(f.wallet(), { confirmed: true });
    expect(localStorage.getItem("gram-bubbles:" + A)).toBeNull();
    expect(localStorage.getItem("gram-self-bubbles:" + A)).toBeNull();
    expect(localStorage.getItem("gram-bubbles:" + B)).toContain("other account");
    expect(localStorage.getItem("gram-self-bubbles:" + B)).toContain("other note");
  });

  it("releases the reset lock when the previous-device selection is empty", async () => {
    const f = await fixture({ candidates: false });
    const { chat } = await corruptStart(f);
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true, previousDeviceId: "" })).rejects.toThrow(/Choose the previous device/);
    await chat.resetDevice!(f.wallet(), { confirmed: true });
    expect(await loadDevice(f.deviceStore(), A)).not.toBeNull();
  });

  it("rejects an unknown previous-device selection before the wallet is asked to sign", async () => {
    const f = await fixture({ candidates: true });
    const { chat } = await corruptStart(f);
    f.signatures.length = 0;
    await expect(chat.resetDevice!(f.wallet(), { confirmed: true, previousDeviceId: "ffffffffffffffff" })).rejects.toThrow(/not reset/);
    expect(f.signatures.filter((entry) => entry.text.startsWith("Gram: reset this device"))).toEqual([]);
  });

  it("preserves conversation state when a transiently unreadable device is recovered", async () => {
    const f = await fixture({ candidates: false });
    const chat = f.service();
    await chat.ensureReady(f.wallet());
    const opened = await chat.openSelf();
    const saved = f.store(A + ":" + opened.topicId!);
    const before = await saved.get("mls-state");
    const device = (await loadDevice(f.deviceStore(), A))!;
    setDeviceLoadFailed(A, true);
    await chat.resetDevice!(f.wallet(), { confirmed: true });
    expect((await loadDevice(f.deviceStore(), A))!.material.deviceId).toBe(device.material.deviceId);
    expect(await saved.get("mls-state")).toEqual(before);
  });

  it("clears the signed-out account's public device ID and preserves other accounts", async () => {
    const f = await fixture({ candidates: false });
    const chat = f.service();
    await chat.ensureReady(f.wallet(B));
    await chat.ensureReady(f.wallet(A));
    const a = chat.currentDeviceId();
    const b = localStorage.getItem("gram-local-device:" + B);
    expect(localStorage.getItem("gram-local-device:" + A)).toBe(a);
    expect(b).toBeTruthy();

    await chat.signOutAccount!(B);
    expect(localStorage.getItem("gram-local-device:" + B)).toBeNull();
    expect(localStorage.getItem("gram-local-device:" + A)).toBe(a);

    await chat.signOutAccount!(A);
    expect(localStorage.getItem("gram-local-device:" + A)).toBeNull();
  });
});
