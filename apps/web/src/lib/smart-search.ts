/**
 * Smart "0.0." prefix behaviour shared by the Chats sidebar search and Wallet discovery search.
 *
 * - Focusing an empty box shows "0.0." so Hedera account numbers are quick to type.
 * - The auto-inserted prefix is tracked separately ({@link SmartSearchState.autoPrefix}) so an
 *   untouched "0.0." never counts as a query, while a "0.0." the user typed on purpose still
 *   behaves like the partial account search it always was.
 * - Typing a non-digit after the prefix drops the prefix ("0.0.w" -> "w", "0.0.0x" -> "0x").
 * - A repeated prefix ("0.0.0.0.9690555", from pasting a full ID after "0.0.") collapses to one.
 * - Backspacing out of "0.0." clears the box instead of trapping the user in the prefix.
 */

export const ACCOUNT_PREFIX = "0.0.";

export interface SmartSearchState {
  /** Raw text shown in the input. */
  value: string;
  /** True while `value` is the untouched "0.0." inserted on focus. */
  autoPrefix: boolean;
}

export const EMPTY_SMART_SEARCH: SmartSearchState = { value: "", autoPrefix: false };

/** Fragments left after deleting characters from the end of "0.0.". */
const PREFIX_FRAGMENTS = new Set(["", "0", "0.", "0.0"]);

/** Collapse repeated leading "0.0." prefixes (ignoring stray whitespace) into a single one. */
export function normalizeAccountPrefix(raw: string): string {
  const leading = raw.replace(/^\s+/, "");
  const repeated = /^(?:0\.0\.\s*){2,}/.exec(leading);
  if (repeated) return ACCOUNT_PREFIX + leading.slice(repeated[0].length).trim();
  if (leading !== raw && /^0\.0\.\d/.test(leading)) return leading.trim();
  return raw;
}

/** Drop a leading "0.0." when what follows is not part of a numeric account ID. */
export function stripPrefixBeforeName(raw: string): string {
  if (!raw.startsWith(ACCOUNT_PREFIX)) return raw;
  const rest = raw.slice(ACCOUNT_PREFIX.length);
  if (rest.length === 0) return raw;
  if (/^[\d.\s]*$/.test(rest)) return raw;
  return rest.replace(/^\s+/, "");
}

/** Focusing an empty search box prefills the "0.0." prefix. */
export function smartSearchOnFocus(state: SmartSearchState): SmartSearchState {
  if (state.value.trim() !== "") return state;
  return { value: ACCOUNT_PREFIX, autoPrefix: true };
}

/** Blurring a box that only holds "0.0." restores the empty placeholder state. */
export function smartSearchOnBlur(state: SmartSearchState): SmartSearchState {
  // Only the untouched auto-inserted prefix is cleared: a "0.0." the user typed on purpose
  // stays, so clicking a partial-search suggestion (which blurs the input) still works.
  if (state.autoPrefix && state.value.trim() === ACCOUNT_PREFIX) return EMPTY_SMART_SEARCH;
  return state;
}

/** Apply an edit (typing, paste, delete) to the previous smart-search state. */
export function smartSearchOnChange(
  previous: SmartSearchState,
  nextRaw: string,
): SmartSearchState {
  const prev = previous.value;
  if (prev.trim() === ACCOUNT_PREFIX && PREFIX_FRAGMENTS.has(nextRaw.trim())) {
    return EMPTY_SMART_SEARCH;
  }

  let next = nextRaw;
  // Typing or pasting digits into an empty (unfocused-prefill) box starts with "0.0.".
  if (prev === "" && /^\s*\d/.test(next) && !/^\s*0\.0\./.test(next)) {
    next = ACCOUNT_PREFIX + next.replace(/^\s+/, "");
  }
  next = normalizeAccountPrefix(next);
  next = stripPrefixBeforeName(next);
  if (next === "") return EMPTY_SMART_SEARCH;

  // The user deliberately typed the whole prefix out (e.g. "0.0." + "0.0.").
  const typedPrefixOut =
    previous.autoPrefix &&
    next.trim() === ACCOUNT_PREFIX &&
    /^(?:\s*0\.0\.\s*){2,}$/.test(nextRaw.replace(/^\s+/, ""));
  const autoPrefix =
    previous.autoPrefix && !typedPrefixOut && next.trim() === ACCOUNT_PREFIX && prev === next;
  return { value: next, autoPrefix };
}

/**
 * The query a raw search string represents. Empty and a bare "0.0." are not queries.
 */
export function effectiveSearchQuery(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === ACCOUNT_PREFIX) return "";
  return trimmed;
}

/**
 * Query used by list filtering and network lookups. An untouched auto-inserted "0.0." is
 * never a query; a "0.0." the user typed is kept so partial account search still works.
 */
export function resolveSearchQuery(state: SmartSearchState): string {
  if (state.autoPrefix) return effectiveSearchQuery(state.value);
  return state.value.trim();
}
