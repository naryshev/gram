import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import {
  createDevice,
  DEVICE_LOAD_ERROR_MESSAGE,
  DeviceLoadError,
  loadDevice,
  saveDevice,
} from "../src/lib/device-keys.js";
import { resetCurveSupportForTests } from "../src/lib/curve-fallback.js";
import { isDeviceLoadFailed, setDeviceLoadFailed } from "../src/lib/device-load-status.js";
import type { MirrorClient } from "../src/lib/mirror.js";

const runtime = vi.hoisted(() => ({
  chat: {
    ensureReady: vi.fn<() => Promise<void>>(),
    openSelf: vi.fn(async () => ({ topicId: null, status: "" })),
  },
}));
vi.mock("../src/components/RuntimeProvider.js", () => ({ useRuntime: () => runtime }));

import { DeviceUnlockRetryBanner } from "../src/components/DeviceUnlockRetryBanner.js";
import { useSession } from "../src/state/session.js";

const ACCOUNT = "0.0.100";

function fixture() {
  const stores = new Map<string, KeyStore>();
  const factory = (name: string): KeyStore => {
    let store = stores.get(name);
    if (!store) {
      store = memoryKeyStore();
      stores.set(name, store);
    }
    return store;
  };
  const mirror: MirrorClient = {
    async getAccount() {
      return null;
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  const service = () => createChatService(mirror, "0.0.77", factory, undefined, { apiUrl: null });
  return { factory, store: factory(ACCOUNT + ":device"), service };
}

function failProbeOnce() {
  resetCurveSupportForTests();
  const subtle = crypto.subtle;
  vi.mocked(subtle.generateKey).mockRestore?.();
  const original = subtle.generateKey.bind(subtle);
  let failed = false;
  vi.spyOn(subtle, "generateKey").mockImplementation(((algorithm: AlgorithmIdentifier, ...rest: unknown[]) => {
    const name = typeof algorithm === "string" ? algorithm : algorithm.name;
    if (name === "Ed25519" && !failed) {
      failed = true;
      return Promise.reject(new DOMException("transient", "OperationError"));
    }
    return (original as (...args: unknown[]) => unknown)(algorithm, ...rest);
  }) as typeof subtle.generateKey);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetCurveSupportForTests();
  setDeviceLoadFailed(ACCOUNT, false);
  useSession.getState().setSession(null);
  runtime.chat.ensureReady.mockReset();
  runtime.chat.openSelf.mockClear();
});

describe("preserve stored device on load failure", () => {
  it("keeps the existing record after a transient probe failure and restores it on retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture();
    const original = await createDevice(ACCOUNT);
    await saveDevice(f.store, original);
    const before = await f.store.get("device-secret");
    const wrapBefore = await f.store.getKey("mls-wrap-key");
    const writes = vi.spyOn(f.store, "put");

    failProbeOnce();
    const service = f.service();
    const wallet = createMemorySession({ accountId: ACCOUNT });
    await expect(service.ensureReady(wallet)).rejects.toBeInstanceOf(DeviceLoadError);
    expect(await f.store.get("device-secret")).toEqual(before);
    expect(await f.store.getKey("mls-wrap-key")).toBe(wrapBefore);
    expect(writes.mock.calls.filter(([key]) => key === "device-secret")).toHaveLength(0);
    expect(isDeviceLoadFailed(ACCOUNT)).toBe(true);

    await service.ensureReady(wallet);
    expect(isDeviceLoadFailed(ACCOUNT)).toBe(false);
    expect(await f.store.get("device-secret")).toEqual(before);
    expect((await loadDevice(f.store, ACCOUNT))?.material.deviceId).toBe(original.material.deviceId);
    service.disconnect();
  });

  it("refuses to overwrite an existing device unless replacement is explicit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture();
    expect(await loadDevice(f.store, ACCOUNT)).toBeNull();
    const original = await createDevice(ACCOUNT);
    const other = await createDevice(ACCOUNT);
    await saveDevice(f.store, original);
    const before = await f.store.get("device-secret");

    await expect(saveDevice(f.store, other)).rejects.toBeInstanceOf(DeviceLoadError);
    expect(await f.store.get("device-secret")).toEqual(before);

    const decrypt = vi.spyOn(crypto.subtle, "decrypt").mockRejectedValueOnce(
      new DOMException("transient decrypt failure", "OperationError"),
    );
    await expect(loadDevice(f.store, ACCOUNT)).rejects.toThrow(DEVICE_LOAD_ERROR_MESSAGE);
    decrypt.mockRestore();
    expect((await loadDevice(f.store, ACCOUNT))?.material.deviceId).toBe(original.material.deviceId);

    await saveDevice(f.store, other, { replace: true });
    expect((await loadDevice(f.store, ACCOUNT))?.material.deviceId).toBe(other.material.deviceId);
  });

  it("allows only one of two concurrent saves to create the device", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture();
    const a = await createDevice(ACCOUNT);
    const b = await createDevice(ACCOUNT);
    const results = await Promise.allSettled([saveDevice(f.store, a), saveDevice(f.store, b)]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect((await loadDevice(f.store, ACCOUNT))?.material.deviceId).toBe(a.material.deviceId);
  });

  it("preserves an unreadable record when starting the chat service", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture();
    const corrupt = new Uint8Array([0x01, 0x02, 0x03]);
    await f.store.put("device-secret", corrupt);
    await expect(loadDevice(f.store, ACCOUNT)).rejects.toBeInstanceOf(DeviceLoadError);
    const service = f.service();
    await expect(service.ensureReady(createMemorySession({ accountId: ACCOUNT }))).rejects.toBeInstanceOf(
      DeviceLoadError,
    );
    expect(await f.store.get("device-secret")).toEqual(corrupt);
    expect(await f.store.getKey("mls-wrap-key")).toBeUndefined();
    service.disconnect();
  });

  it("creates and stores a device when the store is really empty", async () => {
    const f = fixture();
    const service = f.service();
    await service.ensureReady(createMemorySession({ accountId: ACCOUNT }));
    const stored = await loadDevice(f.store, ACCOUNT);
    expect(stored).not.toBeNull();
    expect(stored?.material.account).toBe(ACCOUNT);
    expect(isDeviceLoadFailed(ACCOUNT)).toBe(false);
    service.disconnect();
  });

  it("shows a retry banner only for the affected account and retries startup", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fixture();
    const original = await createDevice(ACCOUNT);
    await saveDevice(f.store, original);
    const service = f.service();
    const wallet = createMemorySession({ accountId: ACCOUNT });
    useSession.getState().setSession(wallet);
    failProbeOnce();
    await service.ensureReady(wallet).catch(() => undefined);

    runtime.chat.ensureReady.mockImplementationOnce(async () => {
      failProbeOnce();
      await service.ensureReady(wallet);
    });
    runtime.chat.ensureReady.mockImplementationOnce(() => service.ensureReady(wallet));

    render(<DeviceUnlockRetryBanner />);
    expect(screen.getByText(DEVICE_LOAD_ERROR_MESSAGE)).toBeTruthy();

    act(() => useSession.getState().setSession(createMemorySession({ accountId: "0.0.200" })));
    expect(screen.queryByTestId("device-unlock-retry")).toBeNull();
    act(() => useSession.getState().setSession(wallet));
    expect(screen.getByText(DEVICE_LOAD_ERROR_MESSAGE)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => expect(runtime.chat.ensureReady).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByText(DEVICE_LOAD_ERROR_MESSAGE)).toBeTruthy();
    expect(runtime.chat.openSelf).not.toHaveBeenCalled();

    resetCurveSupportForTests();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => expect(screen.queryByTestId("device-unlock-retry")).toBeNull());
    expect((await loadDevice(f.store, ACCOUNT))?.material.deviceId).toBe(original.material.deviceId);

    expect(runtime.chat.openSelf).toHaveBeenCalledTimes(1);
    service.disconnect();
  });
});
