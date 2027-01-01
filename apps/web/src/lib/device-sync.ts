export function sameDeviceBytes(a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (a instanceof Uint8Array || b instanceof Uint8Array) return false;
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Public identifier retained so an unreadable legacy or future record can still revoke its device. */
export function rememberLocalDevice(accountId: string, deviceId: string): void {
  try {
    localStorage.setItem("gram-local-device:" + accountId, deviceId);
  } catch {
    // Optional metadata.
  }
}

export function rememberedLocalDevice(accountId: string): string | null {
  try {
    return localStorage.getItem("gram-local-device:" + accountId);
  } catch {
    return null;
  }
}
