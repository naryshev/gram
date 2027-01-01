/** Origins allowed to embed Gram. Verified from HashPack's wallet bundle and Android asset links. */
export const HASHPACK_FRAME_ORIGINS = ["https://wallet.hashpack.app"] as const;

type AncestorLocation = Location & { ancestorOrigins?: DOMStringList };

export function parentFrameOrigin(
  win: Window & typeof globalThis = window,
): string | null {
  try {
    if (win.top === win.self) return null;
  } catch {
    // Cross-origin access to top can throw; treat that as framed.
  }
  const ancestors = (win.location as AncestorLocation).ancestorOrigins;
  if (ancestors && ancestors.length > 0) return ancestors[0] ?? null;
  try {
    if (win.document.referrer) return new URL(win.document.referrer).origin;
  } catch {
    return null;
  }
  return null;
}

export function isHashPackFrame(win: Window & typeof globalThis = window): boolean {
  const origin = parentFrameOrigin(win);
  return origin !== null && (HASHPACK_FRAME_ORIGINS as readonly string[]).includes(origin);
}

export type ConnectionPath = "hashpack-iframe" | "walletconnect-modal";

export function selectConnectionPath(win: Window & typeof globalThis = window): ConnectionPath {
  return isHashPackFrame(win) ? "hashpack-iframe" : "walletconnect-modal";
}
