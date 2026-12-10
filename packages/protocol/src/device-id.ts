import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "./bytes.js";
import { ProtocolError } from "./errors.js";
import type { Bytes, DeviceId } from "./types.js";

/**
 * `device-id` = first 16 lowercase hex characters of SHA-256(raw 32-byte key). §4.3 B1.
 * The worked examples in §4.3 and §4.9 do not satisfy this; verifiers recompute it.
 */
export function deriveDeviceId(rawSigningKey: Bytes): DeviceId {
  if (!(rawSigningKey instanceof Uint8Array) || rawSigningKey.length !== 32) {
    throw new ProtocolError("malformed", "device signing key must be 32 raw bytes");
  }
  const digest = sha256(rawSigningKey);
  return bytesToHex(digest.subarray(0, 8));
}
