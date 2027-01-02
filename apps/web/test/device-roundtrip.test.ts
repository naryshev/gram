import { expect, it } from "vitest";
import { memoryKeyStore } from "@gram/crypto";
import {
  createDevice,
  loadDevice,
  rotateKeyPackage,
  saveDevice,
} from "../src/lib/device-keys.js";

it("restores the same device signing key from the wrapped store", async () => {
  const store = memoryKeyStore();
  const device = await createDevice("0.0.100");
  const before = [...device.material.publicPackage.leafNode.signaturePublicKey];
  await saveDevice(store, device);
  const loaded = await loadDevice(store, "0.0.100");
  expect(loaded?.material.deviceId).toBe(device.material.deviceId);
  expect([...(loaded?.material.publicPackage.leafNode.signaturePublicKey ?? [])]).toEqual(before);
});

it("rotates a KeyPackage with the same signing key and keeps the previous package", async () => {
  const store = memoryKeyStore();
  const device = await createDevice("0.0.100");
  const first = device.material.publicPackage;
  const rotated = await rotateKeyPackage(device);
  expect(rotated.material.deviceId).toBe(device.material.deviceId);
  expect(rotated.material.publicPackage).not.toBe(first);
  expect(rotated.previousPackages?.[0]?.publicPackage).toBe(first);
  await saveDevice(store, rotated);
  const loaded = await loadDevice(store, "0.0.100");
  expect(loaded?.previousPackages).toHaveLength(1);
  expect(loaded?.material.publicPackage.leafNode.signaturePublicKey).toEqual(
    device.material.publicPackage.leafNode.signaturePublicKey,
  );
});
