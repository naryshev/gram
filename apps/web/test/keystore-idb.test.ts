import { describe, expect, it } from "vitest";
import { indexedDbKeyStore } from "../src/lib/keystore-idb.js";

describe("IndexedDB key store", () => {
  it("stores bytes and a non-extractable wrapping key", async () => {
    const store = indexedDbKeyStore(`test-${crypto.randomUUID()}`);
    await store.put("mls-state", new Uint8Array([1, 2, 3]));
    await expect(store.get("mls-state")).resolves.toEqual(new Uint8Array([1, 2, 3]));
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    await expect(store.putKey("mls-wrap-key", key)).resolves.toBe(true);
    await expect(store.putKey("mls-wrap-key", key)).resolves.toBe(false);
    const stored = await store.getKey("mls-wrap-key");
    expect(stored?.extractable).toBe(false);
  });
});
