class DuplicateKeyError extends Error {
  constructor() {
    super("duplicate JSON key");
    this.name = "DuplicateKeyError";
  }
}

/**
 * Walks JSON and rejects duplicate keys, which `JSON.parse` would otherwise keep
 * as the last value. Returns false when the text has no duplicate keys.
 * Throws on input this scanner does not understand; callers treat that as malformed.
 */
export function assertNoDuplicateKeys(text: string): void {
  let i = 0;
  const n = text.length;

  function skipWs(): void {
    while (i < n) {
      const code = text.charCodeAt(i);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) i++;
      else break;
    }
  }

  function parseString(): string {
    if (text[i] !== '"') throw new Error("expected string");
    i++;
    let out = "";
    while (i < n) {
      const c = text[i];
      if (c === undefined) break;
      if (c === '"') {
        i++;
        return out;
      }
      if (c === "\\") {
        i++;
        const escaped = text[i];
        if (escaped === undefined) throw new Error("bad escape");
        i++;
        if (escaped === '"' || escaped === "\\" || escaped === "/") out += escaped;
        else if (escaped === "b") out += "\b";
        else if (escaped === "f") out += "\f";
        else if (escaped === "n") out += "\n";
        else if (escaped === "r") out += "\r";
        else if (escaped === "t") out += "\t";
        else if (escaped === "u") {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("bad unicode escape");
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else throw new Error("bad escape");
        continue;
      }
      if (c.charCodeAt(0) < 0x20) throw new Error("raw control in string");
      out += c;
      i++;
    }
    throw new Error("unterminated string");
  }

  function parseNumber(): void {
    const start = i;
    if (text[i] === "-") i++;
    if (text[i] === "0") i++;
    else if (text[i] !== undefined && text[i]! >= "1" && text[i]! <= "9") {
      while (i < n && text[i]! >= "0" && text[i]! <= "9") i++;
    } else throw new Error("bad number");
    if (text[i] === ".") {
      i++;
      if (text[i] === undefined || text[i]! < "0" || text[i]! > "9")
        throw new Error("bad fraction");
      while (i < n && text[i]! >= "0" && text[i]! <= "9") i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (text[i] === undefined || text[i]! < "0" || text[i]! > "9")
        throw new Error("bad exponent");
      while (i < n && text[i]! >= "0" && text[i]! <= "9") i++;
    }
    if (i === start) throw new Error("empty number");
  }

  function parseValue(): void {
    skipWs();
    const c = text[i];
    if (c === "{") {
      parseObject();
      return;
    }
    if (c === "[") {
      parseArray();
      return;
    }
    if (c === '"') {
      parseString();
      return;
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return;
    }
    parseNumber();
  }

  function parseObject(): void {
    i++;
    skipWs();
    const keys = new Set<string>();
    if (text[i] === "}") {
      i++;
      return;
    }
    while (i < n) {
      skipWs();
      const key = parseString();
      if (keys.has(key)) throw new DuplicateKeyError();
      keys.add(key);
      skipWs();
      if (text[i] !== ":") throw new Error("expected colon");
      i++;
      parseValue();
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        return;
      }
      throw new Error("expected comma or closing brace");
    }
    throw new Error("unterminated object");
  }

  function parseArray(): void {
    i++;
    skipWs();
    if (text[i] === "]") {
      i++;
      return;
    }
    while (i < n) {
      parseValue();
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        return;
      }
      throw new Error("expected comma or closing bracket");
    }
    throw new Error("unterminated array");
  }

  parseValue();
  skipWs();
  if (i !== n) throw new Error("trailing data");
}

export function parseJsonValue(text: string): unknown | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  try {
    assertNoDuplicateKeys(text);
  } catch {
    return null;
  }
  return parsed;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value);
  if (present.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}
