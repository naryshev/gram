import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "./bytes.js";
import { ProtocolError } from "./errors.js";
import type { Bytes, DeviceId } from "./types.js";

/**
 * `device-id` = first 16 lowercase hex characters of SHA-256(raw 32-byte key). §4.3 B1.
 * Sixteen lowercase hex characters (8 bytes of the digest). Spec v0.3.1's example
 * `139e3940e64b5491` is this value for the printed key, not 32 hex characters.
 */
export function deriveDeviceId(rawSigningKey: Bytes): DeviceId {
  if (!(rawSigningKey instanceof Uint8Array) || rawSigningKey.length !== 32) {
    throw new ProtocolError("malformed", "device signing key must be 32 raw bytes");
  }
  const digest = sha256(rawSigningKey);
  return bytesToHex(digest.subarray(0, 8));
}
