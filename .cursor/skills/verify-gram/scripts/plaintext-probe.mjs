/**
 * Host-origin plaintext probe. The canary must not appear in any host-readable
 * surface. Cross-origin iframe document access must throw.
 */

export function canaryIn(value, canary) {
  if (value == null) return false;
  if (typeof value === "string") return value.includes(canary);
  try {
    return JSON.stringify(value).includes(canary);
  } catch {
    return String(value).includes(canary);
  }
}

export async function probeHostPage(page, canary, networkBodies) {
  const findings = [];

  const html = await page.content();
  if (canaryIn(html, canary)) findings.push({ surface: "host-dom-html", detail: "page.content()" });

  const text = await page.evaluate(() => document.documentElement?.innerText ?? "");
  if (canaryIn(text, canary)) findings.push({ surface: "host-dom-text", detail: "innerText" });

  const messages = await page.evaluate(() => window.__gramHostMessages ?? []);
  if (canaryIn(messages, canary)) {
    findings.push({ surface: "postMessage", detail: "window.__gramHostMessages" });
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
  if (canaryIn(liveMessages, canary)) {
    findings.push({ surface: "postMessage-live", detail: "message listener" });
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
  if (canaryIn(storage, canary)) findings.push({ surface: "host-storage", detail: "local/session/cookie/idb names" });

  for (const entry of networkBodies) {
    if (canaryIn(entry.body, canary) || canaryIn(entry.url, canary)) {
      findings.push({ surface: "host-network", detail: entry.url });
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
  if (iframeAccess.readable && canaryIn(iframeAccess.leakedPreview, canary)) {
    findings.push({ surface: "iframe-document", detail: "canary readable through iframe DOM" });
  }

  return { findings, iframeAccess, messageCount: messages.length, storageKeys: Object.keys(storage.local) };
}

export function assertNoCanary(result, canary) {
  if (result.findings.length > 0) {
    const summary = result.findings.map((f) => `${f.surface}: ${f.detail}`).join("; ");
    throw new Error(`plaintext probe found host-readable canary ${canary}: ${summary}`);
  }
}
