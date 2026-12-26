import { expect, it } from "vitest";
import { memoryKeyStore } from "@gram/crypto";
import { createDevice, loadDevice, saveDevice } from "../src/lib/device-keys.js";

it("restores the same device signing key from the wrapped store", async () => {
  const store = memoryKeyStore();
  const device = await createDevice("0.0.100");
  const before = [...device.material.publicPackage.leafNode.signaturePublicKey];
  await saveDevice(store, device);
  const loaded = await loadDevice(store, "0.0.100");
  expect(loaded?.material.deviceId).toBe(device.material.deviceId);
  expect([...(loaded?.material.publicPackage.leafNode.signaturePublicKey ?? [])]).toEqual(before);
});
