/**
 * Stable per-browser installation id. Not a secret and never used for auth.
 * Survives sign-out so re-linking the same browser replaces its previous device.
 */
const KEY = "gram-installation-id";

export function installationId(): string {
  try {
    const existing = localStorage.getItem(KEY);
    if (existing && /^[A-Za-z0-9_-]{16,80}$/.test(existing)) return existing;
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const created = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(KEY, created);
    return created;
  } catch {
    return "";
  }
}

export const INSTALLATION_HEADER = "x-gram-installation-id";
