export type NotifyCategory = "security" | "service" | "update";
export type NotifySenderClass = "standard" | "official";

export const NOTIFY_HPKE_SUITE = "HPKE-v1-0020-0001-0001" as const;
export const NOTIFY_CATEGORIES: readonly NotifyCategory[] = ["security", "service", "update"];
export const NOTIFY_PADDING_BUCKETS = [512, 1024, 2048, 4592] as const;
export const NOTIFY_CT_BUCKETS = [528, 1040, 2064, 4608] as const;
export const MAX_CONTENT_JSON_BYTES = 4096;
export const MAX_CIPHERTEXT_BYTES = 4608;
export const MAX_TITLE_LENGTH = 120;
export const MAX_BODY_LENGTH = 2000;
export const MAX_URL_LENGTH = 512;
export const MAX_TIMESTAMP_DIFF_MS = 330_000;
export const SECRET_WARNING_BANNER =
  "Gram and verified dApps never ask for your seed phrase or private key.";

const ACCOUNT_RE = /^0\.0\.(0|[1-9][0-9]*)$/;
const DAPP_ID_RE = /^dapp_[0-9a-f]{32}$/;
const NOTIFICATION_ID_RE = /^ntf_[0-9a-f]{32}$/;
const DEVICE_ID_RE = /^[0-9a-f]{16}$/;
const ISO_UTC_SECONDS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PRINTABLE_ASCII_RE = /^[\x20-\x7E]+$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function hasTitleControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasBodyControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x0a) || code === 0x7f) return true;
  }
  return false;
}
const UNSAFE_UNICODE_RE =
  /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

// Canonical low-order Curve25519 u-coordinates (little-endian 32 bytes, bit 255 cleared).
const LOW_ORDER_X25519_HEX = new Set<string>([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

export function isValidAccount(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_RE.test(value);
}

export function isValidDappId(value: unknown): value is string {
  return typeof value === "string" && DAPP_ID_RE.test(value);
}

export function isValidNotificationId(value: unknown): value is string {
  return typeof value === "string" && NOTIFICATION_ID_RE.test(value);
}

export function isValidDeviceId(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID_RE.test(value);
}

export function isValidDomain(value: unknown): value is string {
  return typeof value === "string" && DOMAIN_RE.test(value);
}

export function isValidDappName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 60 &&
    PRINTABLE_ASCII_RE.test(value) &&
    value === value.trim()
  );
}

export function isNotifyCategory(value: unknown): value is NotifyCategory {
  return value === "security" || value === "service" || value === "update";
}

export function isValidIsoUtcSeconds(value: unknown): value is string {
  return typeof value === "string" && ISO_UTC_SECONDS_RE.test(value) && !Number.isNaN(Date.parse(value));
}

export function isTimestampWithinSkew(timestampIso: string, acceptedAtIso: string): boolean {
  if (!isValidIsoUtcSeconds(timestampIso) || !isValidIsoUtcSeconds(acceptedAtIso)) return false;
  const ts = Date.parse(timestampIso);
  const acc = Date.parse(acceptedAtIso);
  return Math.abs(ts - acc) <= MAX_TIMESTAMP_DIFF_MS;
}

export function isSmallOrderX25519Key(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return true;
  const masked = new Uint8Array(bytes);
  masked[31] = masked[31]! & 0x7f;
  let hex = "";
  for (let i = 0; i < 32; i += 1) hex += masked[i]!.toString(16).padStart(2, "0");
  return LOW_ORDER_X25519_HEX.has(hex);
}

export function stripUnsafeUnicode(text: string): string {
  return text.replace(UNSAFE_UNICODE_RE, "");
}

export function decodeCanonicalBase64Url(value: string, expectedBytes?: number): Uint8Array | null {
  if (!value || !B64URL_RE.test(value)) return null;
  if (value.length % 4 === 1) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (encodeCanonicalBase64Url(bytes) !== value) return null;
  if (expectedBytes !== undefined && bytes.length !== expectedBytes) return null;
  return bytes;
}

export function encodeCanonicalBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// RFC 3492 punycode decoder for displaying xn-- labels alongside Unicode.
function decodePunycodeLabel(input: string): string {
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  const initialBias = 72;
  const initialN = 128;

  const output: number[] = [];
  const delim = input.lastIndexOf("-");
  const basicEnd = delim > 0 ? delim : 0;
  for (let j = 0; j < basicEnd; j += 1) {
    const cp = input.charCodeAt(j);
    if (cp >= 0x80) return input;
    output.push(cp);
  }

  let n = initialN;
  let bias = initialBias;
  let i = 0;
  let index = basicEnd > 0 ? basicEnd + 1 : 0;

  while (index < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (index >= input.length) return input;
      const cp = input.charCodeAt(index++);
      const digit =
        cp >= 0x30 && cp <= 0x39
          ? cp - 0x30 + 26
          : cp >= 0x41 && cp <= 0x5a
            ? cp - 0x41
            : cp >= 0x61 && cp <= 0x7a
              ? cp - 0x61
              : base;
      if (digit >= base) return input;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const outLen = output.length + 1;
    let delta = oldi === 0 ? Math.floor((i - oldi) / damp) : (i - oldi) >> 1;
    delta += Math.floor(delta / outLen);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    bias = Math.floor(k + ((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff) return input;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

export function decodePunycodeDomain(domain: string): {
  ascii: string;
  unicode: string;
  isPunycode: boolean;
} {
  const lower = domain.toLowerCase();
  const labels = lower.split(".");
  let isPunycode = false;
  const decoded = labels.map((label) => {
    if (label.startsWith("xn--") && label.length > 4) {
      isPunycode = true;
      return decodePunycodeLabel(label.slice(4));
    }
    return label;
  });
  return { ascii: lower, unicode: decoded.join("."), isPunycode };
}

export function formatDomainDisplay(domain: string): string {
  const { ascii, unicode, isPunycode } = decodePunycodeDomain(domain);
  if (isPunycode && unicode !== ascii) {
    return `${unicode} (${ascii})`;
  }
  return ascii;
}

export interface UrlValidationResult {
  allowed: boolean;
  href: string | null;
  host: string | null;
  reason?: string;
}

export function validateNotificationUrl(
  rawUrl: string | null,
  registeredDomains: readonly string[],
): UrlValidationResult {
  if (rawUrl === null) return { allowed: false, href: null, host: null, reason: "empty" };
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    return { allowed: false, href: null, host: null, reason: "length" };
  }
  if (rawUrl !== rawUrl.trim() || hasTitleControlChar(rawUrl) || LONE_SURROGATE_RE.test(rawUrl)) {
    return { allowed: false, href: null, host: null, reason: "control" };
  }
  if (!rawUrl.startsWith("https://")) {
    return { allowed: false, href: null, host: null, reason: "scheme" };
  }
  const afterScheme = rawUrl.slice("https://".length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (!rawAuthority || rawAuthority.includes("@") || rawAuthority.includes(":") || rawAuthority.includes("\\")) {
    return { allowed: false, href: null, host: null, reason: "authority" };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, href: null, host: null, reason: "parse" };
  }
  if (parsed.protocol !== "https:") {
    return { allowed: false, href: null, host: null, reason: "scheme" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { allowed: false, href: null, host: null, reason: "userinfo" };
  }
  if (parsed.port !== "") {
    return { allowed: false, href: null, host: null, reason: "port" };
  }
  const host = parsed.hostname;
  if (!isValidDomain(host) || rawAuthority.toLowerCase() !== host) {
    return { allowed: false, href: null, host: null, reason: "host" };
  }
  const validRegistered = registeredDomains.filter((d) => isValidDomain(d));
  if (!validRegistered.includes(host)) {
    return { allowed: false, href: null, host: null, reason: "domain_mismatch" };
  }
  return { allowed: true, href: parsed.href, host };
}

const SECRET_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "seed phrase", re: /\bseed\s*(?:phrase|words?|key)\b/i },
  { label: "recovery phrase", re: /\brecovery\s*(?:phrase|words?|seed)\b/i },
  { label: "secret phrase", re: /\b(?:secret|backup|wallet)\s*(?:phrase|recovery|seed|words?)\b/i },
  { label: "mnemonic", re: /\bmnemonics?\b/i },
  { label: "private key", re: /\b(?:private|priv|secret)\s*keys?\b/i },
  { label: "word phrase", re: /\b(?:12|24)\s*(?:word|words)\s*(?:phrase|seed|recovery|backup|key|mnemonic)?\b/i },
  {
    label: "passphrase request",
    re: /\b(?:enter|paste|share|provide|submit|reveal|input|type|export|send|confirm|verify)\b[^.\n]{0,40}\b(?:seed|private\s*key|recovery|mnemonic|secret\s*key)\b/i,
  },
];

function normalizeForSecretCheck(input: string): string {
  const nfkc = stripUnsafeUnicode(input.normalize("NFKC"));
  return nfkc.replace(/[_./\\-]+/g, " ").replace(/\s+/g, " ");
}

function collapseSpacedLetters(input: string): string {
  return input.replace(/\b(?:[a-z]\s+){3,}[a-z]\b/gi, (match) => match.replace(/\s+/g, ""));
}

export interface SecretCheckResult {
  blocked: boolean;
  reason?: string;
}

export function detectSecretRequest(content: {
  title: string;
  body: string;
  url: string | null;
}): SecretCheckResult {
  const combined = [content.title, content.body, content.url ?? ""].join("\n");
  const normalized = normalizeForSecretCheck(combined);
  const deobfuscated = collapseSpacedLetters(normalized);
  for (const candidate of [normalized, deobfuscated]) {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.re.test(candidate)) {
        return { blocked: true, reason: pattern.label };
      }
    }
  }
  return { blocked: false };
}

export interface ValidatedNotifyContent {
  category: NotifyCategory;
  title: string;
  body: string;
  url: string | null;
}

export function validateNotificationContent(content: unknown): ValidatedNotifyContent | null {
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  const keys = Object.keys(content);
  if (
    keys.length !== 4 ||
    keys[0] !== "category" ||
    keys[1] !== "title" ||
    keys[2] !== "body" ||
    keys[3] !== "url"
  ) {
    return null;
  }
  const { category, title, body, url } = content as Record<string, unknown>;
  if (!isNotifyCategory(category)) return null;
  if (
    typeof title !== "string" ||
    title.length < 1 ||
    title.length > MAX_TITLE_LENGTH ||
    hasTitleControlChar(title) ||
    LONE_SURROGATE_RE.test(title)
  ) {
    return null;
  }
  if (
    typeof body !== "string" ||
    body.length > MAX_BODY_LENGTH ||
    hasBodyControlChar(body) ||
    LONE_SURROGATE_RE.test(body)
  ) {
    return null;
  }
  if (url !== null) {
    if (
      typeof url !== "string" ||
      url.length > MAX_URL_LENGTH ||
      hasTitleControlChar(url) ||
      LONE_SURROGATE_RE.test(url)
    ) {
      return null;
    }
  }
  const contentJson = JSON.stringify({ category, title, body, url });
  if (new TextEncoder().encode(contentJson).byteLength > MAX_CONTENT_JSON_BYTES) {
    return null;
  }
  return { category, title, body, url };
}

export function effectiveNotificationCategory(
  category: NotifyCategory,
  senderClass: NotifySenderClass | undefined,
): NotifyCategory {
  if (category === "security" && senderClass !== "official") {
    return "service";
  }
  return category;
}

export function padNotificationPlaintext(jsonBytes: Uint8Array): Uint8Array {
  const needed = 2 + jsonBytes.length;
  const bucket = NOTIFY_PADDING_BUCKETS.find((size) => size >= needed);
  if (!bucket) {
    throw new Error("notification plaintext exceeds maximum padding bucket");
  }
  const out = new Uint8Array(bucket);
  out[0] = (jsonBytes.length >> 8) & 0xff;
  out[1] = jsonBytes.length & 0xff;
  out.set(jsonBytes, 2);
  return out;
}

export function unpadNotificationPlaintext(padded: Uint8Array): Uint8Array | null {
  if (!(NOTIFY_PADDING_BUCKETS as readonly number[]).includes(padded.length)) {
    return null;
  }
  const len = (padded[0]! << 8) | padded[1]!;
  if (len === 0 || len > padded.length - 2) {
    return null;
  }
  for (let i = 2 + len; i < padded.length; i += 1) {
    if (padded[i] !== 0) return null;
  }
  return padded.subarray(2, 2 + len);
}

export function formatApprovedDappBadge(dapp: {
  name: string;
  status: string;
  domains: readonly string[];
}): string | null {
  if (dapp.status !== "approved" || !isValidDappName(dapp.name)) return null;
  const sorted = [...dapp.domains].filter((d) => isValidDomain(d)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const primary = sorted[0];
  if (!primary) return null;
  return `Verified · ${dapp.name} (${formatDomainDisplay(primary)})`;
}
