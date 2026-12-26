/** 50 billion HBAR, in tinybars. Hedera total supply. */
export const MAX_TINYBARS = 5_000_000_000_000_000_000n;
const TINYBAR = 100_000_000n;

export type HbarParse =
  | { ok: true; tinybars: bigint }
  | { ok: false; message: string };

/** Parse a decimal HBAR string into exact tinybars. Rejects more than 8 fractional digits. */
export function parseHbarToTinybars(raw: string): HbarParse {
  const value = raw.trim();
  if (!/^(0|[1-9][0-9]*)(\.[0-9]{1,8})?$/.test(value)) {
    return {
      ok: false,
      message: "Enter an HBAR amount with at most 8 decimal places.",
    };
  }
  const [whole = "0", fraction = ""] = value.split(".");
  const tinybars = BigInt(whole) * TINYBAR + BigInt(fraction.padEnd(8, "0"));
  if (tinybars <= 0n) {
    return { ok: false, message: "Enter an HBAR amount greater than zero." };
  }
  if (tinybars > MAX_TINYBARS) {
    return { ok: false, message: "That HBAR amount is above the Hedera supply." };
  }
  return { ok: true, tinybars };
}

/** Exact HBAR decimal string from tinybars. Does not use IEEE floats. */
export function formatTinybars(tinybars: bigint): string {
  const negative = tinybars < 0n;
  const value = negative ? -tinybars : tinybars;
  const whole = value / TINYBAR;
  const fraction = (value % TINYBAR).toString().padStart(8, "0").replace(/0+$/, "");
  const text = fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
  return negative ? `-${text}` : text;
}
