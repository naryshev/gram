/**
 * Host-origin probe. Needles are canary text, names, and keys.
 * Host-owned listing copy is ignored; Gram-origin postMessage payloads are not.
 */

export function needleIn(value, needle) {
  if (value == null || needle == null || needle === "") return false;
  if (typeof value === "string") return value.includes(needle);
  try {
    return JSON.stringify(value).includes(needle);
  } catch {
    return String(value).includes(needle);
  }
}

const FORBIDDEN_EVENT_KEYS = [
  "text",
  "body",
  "message",
  "plaintext",
  "name",
  "displayName",
  "title",
  "secret",
  "secretKey",
  "secretKeyHex",
  "privateKey",
  "keyHex",
];

function forbiddenKeysIn(data) {
  if (!data || typeof data !== "object") return [];
  return FORBIDDEN_EVENT_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(data, key));
}

export async function probeHostPage(page, needles, networkBodies) {
  const findings = [];
  const list = Array.isArray(needles) ? needles : [needles];

  const html = await page.content();
  const text = await page.evaluate(() => document.documentElement?.innerText ?? "");
  for (const needle of list) {
    if (needleIn(html, needle)) findings.push({ surface: "host-dom-html", detail: needle });
    if (needleIn(text, needle)) findings.push({ surface: "host-dom-text", detail: needle });
  }

  const messages = await page.evaluate(() => window.__gramHostMessages ?? []);
  for (const needle of list) {
    if (needleIn(messages, needle)) {
      findings.push({ surface: "postMessage", detail: needle });
    }
  }
  for (const entry of messages) {
    const bad = forbiddenKeysIn(entry.data);
    if (bad.length) findings.push({ surface: "postMessage-schema", detail: bad.join(",") });
  }

  const liveMessages = await page.evaluate(() => {
    return new Promise((resolve) => {
      const seen = [];
      const onMsg = (event) => {
        seen.push({ origin: event.origin, data: event.data });
      };
      window.addEventListener("message", onMsg);
      setTimeout(() => {
        window.removeEventListener("message", onMsg);
        resolve(seen);
      }, 50);
    });
  });
  for (const needle of list) {
    if (needleIn(liveMessages, needle)) {
      findings.push({ surface: "postMessage-live", detail: needle });
    }
  }

  const storage = await page.evaluate(async () => {
    const dump = { local: {}, session: {}, cookies: document.cookie, idb: [] };
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      dump.local[key] = localStorage.getItem(key);
    }
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      dump.session[key] = sessionStorage.getItem(key);
    }
    if (indexedDB.databases) {
      const dbs = await indexedDB.databases();
      dump.idb = dbs.map((db) => db.name);
    }
    return dump;
  });
  for (const needle of list) {
    if (needleIn(storage, needle)) {
      findings.push({ surface: "host-storage", detail: needle });
    }
  }

  for (const entry of networkBodies) {
    for (const needle of list) {
      if (needleIn(entry.body, needle) || needleIn(entry.url, needle)) {
        findings.push({ surface: "host-network", detail: `${entry.url} ${needle}` });
      }
    }
  }

  const iframeAccess = await page.evaluate(() => {
    const iframe = document.querySelector("iframe[data-gram-embed], iframe");
    if (!iframe) return { present: false, threw: false, readable: false };
    try {
      const doc = iframe.contentDocument || iframe.contentWindow?.document;
      const leaked = doc ? String(doc.documentElement?.innerText || "") : "";
      return { present: true, threw: false, readable: true, leakedPreview: leaked.slice(0, 120) };
    } catch (error) {
      return {
        present: true,
        threw: true,
        readable: false,
        name: error?.name ?? "Error",
        message: String(error?.message ?? error),
      };
    }
  });

  if (iframeAccess.present && !iframeAccess.threw) {
    findings.push({
      surface: "iframe-document",
      detail: "cross-origin iframe document was readable",
    });
  }

  return {
    findings,
    iframeAccess,
    messageCount: messages.length,
    storageKeys: Object.keys(storage.local),
    messages,
  };
}

export function assertNoNeedles(result) {
  if (result.findings.length > 0) {
    const summary = result.findings.map((f) => `${f.surface}: ${f.detail}`).join("; ");
    throw new Error(`host probe found readable secrets: ${summary}`);
  }
}

export const canaryIn = needleIn;
export function assertNoCanary(result) {
  assertNoNeedles(result);
}
