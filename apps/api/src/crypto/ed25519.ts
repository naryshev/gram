import { ed25519 } from "@noble/curves/ed25519.js";

/** A 32-byte Ed25519 point that decodes and is not in the small-order torsion subgroup. */
export function isUsableEd25519Key(key: Uint8Array): boolean {
  if (key.length !== 32) return false;
  try {
    if (ed25519.Point.fromBytes(key, true).isSmallOrder()) return false;
    // Reject non-canonical encodings as well.
    return !ed25519.Point.fromBytes(key).isSmallOrder();
  } catch {
    return false;
  }
}

export function verifyStrictEd25519(
  key: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (signature.length !== 64 || !isUsableEd25519Key(key)) return false;
  try {
    return ed25519.verify(signature, message, key, { zip215: false });
  } catch {
    return false;
  }
}
