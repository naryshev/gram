const APP_ID_RE = /^dapp_[0-9a-f]{32}$/;
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UNSAFE_RE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/gu; // eslint-disable-line no-control-regex -- strips control characters

export const MAX_CONTEXT_TITLE = 120;
export const MAX_APP_NAME = 60;

export function isAppId(value: unknown): value is string {
  return typeof value === "string" && APP_ID_RE.test(value);
}

export function isConversationId(value: unknown): value is string {
  return typeof value === "string" && CONVERSATION_ID_RE.test(value);
}

export function isDomain(value: unknown): value is string {
  return typeof value === "string" && DOMAIN_RE.test(value);
}

export function isAppName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_APP_NAME) return false;
  if (value !== value.trim()) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

export function stripUnsafeText(text: string): string {
  return text.replace(UNSAFE_RE, "");
}

const UNSAFE_TITLE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|[\uD800-\uDFFF]/u;

/**
 * Context title after decryption: returned unchanged only when valid, otherwise null.
 * Rejects (never strips) control, format, bidi, zero-width and tag characters, lone
 * surrogates and line separators; requires NFC, 1..120 code points, not only whitespace.
 */
export function validContextTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (UNSAFE_TITLE_RE.test(value)) return null;
  if (value.normalize("NFC") !== value) return null;
  const length = Array.from(value).length;
  if (length < 1 || length > MAX_CONTEXT_TITLE) return null;
  if (value.trim().length === 0) return null;
  return value;
}

function decodePunycodeLabel(input: string): string | null {
  const output: number[] = [];
  const delim = input.lastIndexOf("-");
  const basicEnd = delim > 0 ? delim : 0;
  for (let j = 0; j < basicEnd; j += 1) {
    const cp = input.charCodeAt(j);
    if (cp >= 0x80) return null;
    output.push(cp);
  }
  let n = 128;
  let bias = 72;
  let i = 0;
  let index = basicEnd > 0 ? basicEnd + 1 : 0;
  while (index < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (index >= input.length) return null;
      const cp = input.charCodeAt(index++);
      const digit =
        cp >= 0x30 && cp <= 0x39 ? cp - 22 : cp >= 0x41 && cp <= 0x5a ? cp - 0x41 : cp >= 0x61 && cp <= 0x7a ? cp - 0x61 : 36;
      if (digit >= 36) return null;
      i += digit * w;
      if (!Number.isSafeInteger(i)) return null;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) break;
      w *= 36 - t;
    }
    const outLen = output.length + 1;
    let delta = oldi === 0 ? Math.floor((i - oldi) / 700) : (i - oldi) >> 1;
    delta += Math.floor(delta / outLen);
    let k = 0;
    while (delta > 455) {
      delta = Math.floor(delta / 35);
      k += 36;
    }
    bias = Math.floor(k + (36 * delta) / (delta + 38));
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    output.splice(i++, 0, n);
  }
  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

/** Domain as registered (lowercase ASCII); punycode labels also show their decoded Unicode form. */
export function displayDomain(domain: string): string {
  const ascii = domain.toLowerCase();
  let punycode = false;
  const decoded = ascii.split(".").map((label) => {
    if (!label.startsWith("xn--") || label.length <= 4) return label;
    const unicode = decodePunycodeLabel(label.slice(4));
    if (unicode === null || unicode === label) return label;
    punycode = true;
    return stripUnsafeText(unicode);
  });
  const unicode = decoded.join(".");
  return punycode && unicode !== ascii ? `${unicode} (${ascii})` : ascii;
}

export function primaryDomain(domains: readonly string[]): string | null {
  const valid = domains.filter(isDomain).sort();
  return valid[0] ?? null;
}
