import { useRef, type KeyboardEvent, type RefObject } from "react";
import {
  smartSearchOnBlur,
  smartSearchOnChange,
  smartSearchOnFocus,
  EMPTY_SMART_SEARCH,
  type SmartSearchState,
} from "../lib/smart-search.js";

interface SearchPillProps {
  state: SmartSearchState;
  onStateChange(next: SmartSearchState): void;
  ariaLabel: string;
  placeholder: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  /** Extra attributes for Wallet discovery's suggestion list. */
  ariaControls?: string;
  ariaBusy?: boolean;
  className?: string;
}

/**
 * Unified pill search box (Chats sidebar + Wallet discovery): magnifier on the left,
 * borderless input in the middle, clear × on the right, with the smart "0.0." prefix.
 */
export function SearchPill({
  state,
  onStateChange,
  ariaLabel,
  placeholder,
  inputRef,
  ariaControls,
  ariaBusy,
  className,
}: SearchPillProps) {
  const ownRef = useRef<HTMLInputElement | null>(null);
  const ref = inputRef ?? ownRef;
  const skipPrefillRef = useRef(false);

  function placeCaretAtEnd() {
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el || document.activeElement !== el) return;
      const end = el.value.length;
      try {
        el.setSelectionRange(end, end);
      } catch {
        // Some input types do not support selection ranges.
      }
    });
  }

  function clear() {
    onStateChange(EMPTY_SMART_SEARCH);
    const el = ref.current;
    if (el && document.activeElement !== el) {
      // Refocusing after × must not immediately re-insert the "0.0." prefix.
      skipPrefillRef.current = true;
      el.focus();
    }
  }

  return (
    <div className={className ? `search-pill ${className}` : "search-pill"}>
      <svg
        className="search-pill-icon"
        viewBox="0 0 24 24"
        width="18"
        height="18"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" strokeWidth="2" />
        <path d="m20 20-3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <input
        ref={ref}
        className="search-pill-input"
        type="text"
        value={state.value}
        onChange={(event) => onStateChange(smartSearchOnChange(state, event.target.value))}
        onFocus={() => {
          if (skipPrefillRef.current) {
            skipPrefillRef.current = false;
            return;
          }
          const next = smartSearchOnFocus(state);
          if (next !== state) {
            onStateChange(next);
            placeCaretAtEnd();
          }
        }}
        onBlur={() => {
          skipPrefillRef.current = false;
          const next = smartSearchOnBlur(state);
          if (next !== state) onStateChange(next);
        }}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key === "Escape" && state.value) {
            event.preventDefault();
            onStateChange(EMPTY_SMART_SEARCH);
          }
        }}
        inputMode="text"
        autoComplete="off"
        spellCheck={false}
        aria-label={ariaLabel}
        aria-controls={ariaControls}
        aria-busy={ariaBusy || undefined}
        placeholder={placeholder}
      />
      {state.value ? (
        <button
          className="search-pill-clear"
          type="button"
          aria-label="Clear query"
          onMouseDown={(event) => event.preventDefault()}
          onClick={clear}
        >
          <span aria-hidden="true">×</span>
        </button>
      ) : null}
    </div>
  );
}
