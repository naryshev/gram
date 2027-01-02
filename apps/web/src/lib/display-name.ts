/**
 * Render-time cleanup for names that other people control (wallet display
 * names, handles, group and channel names).
 *
 * Removes characters that are invisible or reorder text, which can be used to
 * spoof another wallet or hide part of a name:
 * - bidi controls: U+061C, U+200E, U+200F, U+202A-U+202E, U+2066-U+2069
 * - zero-width and invisible format characters: U+00AD, U+200B-U+200D, U+2060-U+2064, U+FEFF
 * - Unicode tag characters: U+E0000-U+E007F
 * - C0/C1 control characters other than tab, newline and carriage return
 *
 * Visible letters, including the HashPack ".\u210f" suffix, are kept. The stored
 * value is never changed; only what is shown.
 */
function isSpoofingCodePoint(code: number): boolean {
  if (code <= 0x1f) return code !== 0x09 && code !== 0x0a && code !== 0x0d;
  if (code >= 0x7f && code <= 0x9f) return true;
  if (code === 0x00ad || code === 0x061c) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2060 && code <= 0x2064) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  if (code === 0xfeff) return true;
  return code >= 0xe0000 && code <= 0xe007f;
}

export function sanitizeDisplayName(value: string): string {
  let out = "";
  let changed = false;
  for (const ch of value) {
    if (isSpoofingCodePoint(ch.codePointAt(0) ?? 0)) {
      changed = true;
      continue;
    }
    out += ch;
  }
  return changed ? out : value;
}

/** Sanitize and trim; returns null when nothing visible is left. */
export function sanitizeDisplayNameOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const cleaned = sanitizeDisplayName(value).trim();
  return cleaned.length > 0 ? cleaned : null;
}
