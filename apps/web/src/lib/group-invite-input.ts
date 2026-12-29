import { EVM_ACCOUNT_MESSAGE, parseAccountId } from "./account.js";
import { parseExploreQuery } from "./explore.js";
import type { FriendBookmark } from "./friends.js";
import { ACCOUNT_PREFIX, smartSearchOnChange, type SmartSearchState } from "./smart-search.js";

const DIGIT_ZEROS = [
  0x0660, 0x06f0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0e50,
  0x0ed0, 0x0f20, 0x1040, 0x17e0, 0x1810,
];

/** Clean pasted or mobile-keyboard text while preserving spaces between words. */
export function cleanGroupInviteInput(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/\s/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, "")
    .replace(/\p{Nd}/gu, (char) => {
      const code = char.codePointAt(0)!;
      for (const zero of DIGIT_ZEROS) {
        if (code >= zero && code <= zero + 9) return String(code - zero);
      }
      return char;
    })
    .replace(/[。．․‧·∙・٫｡]/gu, ".");
}

export function normalizeGroupInviteInput(raw: string): string {
  let value = cleanGroupInviteInput(raw).trim();
  // Whitespace inside an account ID is insignificant; keep it in friend nicknames.
  if (/^[\d.\s]+$/.test(value) || /^(?:0\.0\.\s*)+0x[\s\S]*$/i.test(value)) {
    value = value.replace(/\s+/g, "");
  }
  const prefixes = /^(?:0\.0\.\s*)+/.exec(value);
  if (prefixes) {
    const rest = value.slice(prefixes[0].length).trim();
    if (rest.length === 0) return ACCOUNT_PREFIX;
    if (/^0x/i.test(rest)) return rest;
    // A name typed or pasted after the automatically inserted prefix.
    if (!/^[\d.]+$/.test(rest)) return rest;
    return ACCOUNT_PREFIX + rest;
  }
  if (/^\d+$/.test(value)) return ACCOUNT_PREFIX + value;
  return value;
}

export function groupInviteOnChange(
  previous: SmartSearchState,
  raw: string,
  textMode = false,
): SmartSearchState {
  const cleaned = cleanGroupInviteInput(raw);
  if (textMode) return { value: cleaned, autoPrefix: false };
  const normalized = cleaned.trimStart();
  const repeated = /^(?:0\.0\.\s*){2,}/.exec(normalized);
  const next = repeated ? ACCOUNT_PREFIX + normalized.slice(repeated[0].length) : cleaned;
  return smartSearchOnChange(previous, next);
}

export type GroupInviteTarget =
  | { kind: "account"; accountId: string }
  | { kind: "name"; name: string; friendAccountId: string | null; isHandle: boolean }
  | { kind: "error"; message: string };

export interface InviteFriend extends FriendBookmark {
  displayName?: string | null;
}

function nameKey(value: string): string {
  return cleanGroupInviteInput(value).trim().toLowerCase().replace(/\.ħ$/u, ".hbar");
}

export function matchingInviteFriends(friends: InviteFriend[], raw: string): InviteFriend[] {
  const query = cleanGroupInviteInput(raw).trim().toLowerCase();
  const needle = query === ACCOUNT_PREFIX ? "" : query;
  const numericNeedle = needle.startsWith(ACCOUNT_PREFIX)
    ? (needle.split(ACCOUNT_PREFIX).pop() ?? "")
    : needle;
  return friends.filter((friend) => {
    const account = parseAccountId(friend.accountId);
    if (!account.ok) return false;
    if (!needle) return true;
    const labels = [friend.nickname, friend.displayName ?? ""].map((label) =>
      label.normalize("NFKC").toLowerCase().replace(/\.ħ$/u, ".hbar"),
    );
    if (labels.some((label) => label.includes(nameKey(needle)))) return true;
    if (friend.accountId.includes(needle)) return true;
    return /^\d+$/.test(numericNeedle) && friend.accountId.includes(numericNeedle);
  });
}

export function parseGroupInviteTarget(raw: string, friends: InviteFriend[]): GroupInviteTarget {
  const value = normalizeGroupInviteInput(raw);
  if (/^0x/i.test(value)) return { kind: "error", message: EVM_ACCOUNT_MESSAGE };
  const parsed = parseAccountId(value);
  if (parsed.ok) return { kind: "account", accountId: parsed.accountId };
  if (!value || /^[\d.]+$/.test(value)) {
    return { kind: "error", message: parsed.message };
  }

  const key = nameKey(value);
  const isHandle = key.endsWith(".hbar");
  const matches = friends.filter((friend) => {
    if (!parseAccountId(friend.accountId).ok) return false;
    if (isHandle) {
      return nameKey(friend.displayName ?? "") === key || nameKey(friend.nickname) === key;
    }
    return nameKey(friend.nickname) === key || nameKey(friend.displayName ?? "") === key;
  });
  const unique = [...new Set(matches.map((friend) => friend.accountId))];
  if (unique.length > 1 && !isHandle) {
    return {
      kind: "error",
      message: "More than one friend has that name. Choose a suggestion or enter a 0.0.x account.",
    };
  }

  const handle = isHandle ? key : value;
  const lookup = parseExploreQuery(handle);
  if (!lookup.ok && lookup.code === "evm") return { kind: "error", message: lookup.message };
  if (unique.length === 1) {
    return { kind: "name", name: handle, friendAccountId: unique[0]!, isHandle };
  }
  if (!lookup.ok) {
    return {
      kind: "error",
      message:
        "Enter a native Hedera account ID in the form 0.0.<number>, a name.hbar, or a friend's name.",
    };
  }
  return { kind: "name", name: handle, friendAccountId: null, isHandle };
}
