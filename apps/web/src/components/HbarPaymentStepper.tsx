import { useMemo, useRef, useState } from "react";
import { formatTinybars, parseHbarToTinybars, stepHbarTinybars, TINYBAR } from "../lib/hbar.js";

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "back"] as const;

function displayAmount(raw: string): string {
  const parsed = parseHbarToTinybars(raw);
  if (parsed.ok) return `${formatTinybars(parsed.tinybars)} ℏ`;
  if (!raw.trim()) return "0 ℏ";
  return `${raw} ℏ`;
}

function applyKey(raw: string, key: (typeof KEYS)[number], replace: boolean): string {
  if (key === "back") {
    const next = raw.slice(0, -1);
    return next;
  }
  const base = replace ? "" : raw;
  if (key === ".") {
    if (base.includes(".")) return base || "0.";
    return `${base || "0"}.`;
  }
  if (base.includes(".")) {
    const fraction = base.split(".")[1] ?? "";
    if (fraction.length >= 8) return base;
  }
  if (base === "0") return key;
  return `${base}${key}`;
}

export function HbarPaymentStepper({
  busy,
  balanceTinybars,
  onSend,
  onCancel,
}: {
  busy: boolean;
  balanceTinybars: bigint | null;
  onSend: (raw: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [raw, setRaw] = useState("1");
  const [keypad, setKeypad] = useState(false);
  const [replaceNext, setReplaceNext] = useState(true);
  const [error, setError] = useState("");
  const sendLockRef = useRef(false);
  const parsed = useMemo(() => parseHbarToTinybars(raw), [raw]);
  const currentTinybars = parsed.ok ? parsed.tinybars : TINYBAR;
  const steppersDisabled = busy || !parsed.ok;

  function step(direction: 1 | -1) {
    if (!parsed.ok) return;
    let next = stepHbarTinybars(currentTinybars, direction);
    if (direction > 0 && balanceTinybars !== null && next > balanceTinybars) {
      next = balanceTinybars > 0n ? balanceTinybars : currentTinybars;
    }
    setRaw(formatTinybars(next));
    setReplaceNext(true);
    setError("");
  }

  async function send() {
    if (sendLockRef.current || busy) return;
    const amount = parseHbarToTinybars(raw);
    if (!amount.ok) {
      setError(amount.message);
      return;
    }
    if (balanceTinybars !== null && amount.tinybars > balanceTinybars) {
      setError("That amount is more than the wallet balance.");
      return;
    }
    sendLockRef.current = true;
    setError("");
    try {
      await onSend(raw);
    } finally {
      sendLockRef.current = false;
    }
  }

  return (
    <div className="pay-sheet" role="dialog" aria-label="Send HBAR payment">
      <div className="pay-stepper">
        <button
          className="composer-icon"
          type="button"
          aria-label="Decrease amount"
          disabled={steppersDisabled}
          onClick={() => step(-1)}
        >
          −
        </button>
        <div className="pay-amt" aria-live="polite">
          {displayAmount(raw)}
        </div>
        <button
          className="composer-icon"
          type="button"
          aria-label="Increase amount"
          disabled={steppersDisabled}
          onClick={() => step(1)}
        >
          +
        </button>
      </div>
      <button
        className="ghost pay-keypad-toggle"
        type="button"
        onClick={() => {
          setKeypad((open) => !open);
          setReplaceNext(true);
        }}
      >
        {keypad ? "Hide Keypad" : "Show Keypad"}
      </button>
      {keypad ? (
        <div className="pay-keypad-wrap">
          <input
            className="pay-amount-input"
            value={raw}
            onChange={(event) => {
              setRaw(event.target.value);
              setReplaceNext(false);
              setError("");
            }}
            aria-label="Custom HBAR amount"
            inputMode="decimal"
            autoComplete="off"
          />
          <div className="pay-keypad" role="group" aria-label="HBAR keypad">
            {KEYS.map((key) => (
              <button
                key={key}
                type="button"
                aria-label={key === "back" ? "Backspace" : key}
                onClick={() => {
                  setRaw((current) => applyKey(current, key, replaceNext && key !== "back"));
                  setReplaceNext(false);
                  setError("");
                }}
              >
                {key === "back" ? "⌫" : key}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}
      <div className="pay-actions">
        <button className="btn" type="button" disabled={busy} onClick={() => void send()}>
          Send ℏ
        </button>
        <button className="ghost" type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
