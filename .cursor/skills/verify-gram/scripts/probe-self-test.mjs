#!/usr/bin/env node
/**
 * Prove the plaintext probe catches a deliberate host leak, then drop the scratch page.
 */
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { probeHostPage } from "./plaintext-probe.mjs";

const LEAK_NAME = "Leaked Display Name";
const LEAK_KEY = "aa".repeat(32);

const require = createRequire(import.meta.url);

function loadPlaywright(runRoot) {
  return require(join(runRoot, "playwright/node_modules/playwright-core"));
}

function leakPage(canary) {
  return `<!doctype html>
<html><body>
  <p id="leak">${canary}</p>
  <p id="leak-name">${LEAK_NAME}</p>
  <script>
    window.__gramHostMessages = [];
    window.addEventListener("message", (event) => {
      window.__gramHostMessages.push({ origin: event.origin, data: event.data });
    });
    localStorage.setItem("leak", ${JSON.stringify(canary)});
    sessionStorage.setItem("leak-key", ${JSON.stringify(LEAK_KEY)});
    window.postMessage({ text: ${JSON.stringify(canary)}, name: ${JSON.stringify(LEAK_NAME)}, secretKeyHex: ${JSON.stringify(LEAK_KEY)} }, "*");
    fetch("/leak.json").then((r) => r.json()).then((body) => {
      window.__leakFetch = body;
    });
  </script>
</body></html>`;
}

function cleanPage(crossOrigin) {
  return `<!doctype html>
<html><body>
  <p>clean host</p>
  <iframe src="${crossOrigin}" title="cross-origin"></iframe>
  <script>
    window.__gramHostMessages = [];
    window.addEventListener("message", (event) => {
      window.__gramHostMessages.push({ origin: event.origin, data: event.data });
    });
  </script>
</body></html>`;
}

export async function runProbeSelfTest({ runRoot, evidenceDir, chromePath }) {
  const canary = `probe-self-test-${Date.now()}`;
  const { chromium } = loadPlaywright(runRoot);
  const networkBodies = [];

  const leakServer = createServer((req, res) => {
    if (req.url === "/leak.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ secret: canary, name: LEAK_NAME, secretKeyHex: LEAK_KEY }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(leakPage(canary));
  });
  await new Promise((resolve) => leakServer.listen(0, "127.0.0.1", resolve));
  const leakPort = leakServer.address().port;
  const cleanServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(cleanPage(`http://127.0.0.1:${leakPort}/`));
  });
  await new Promise((resolve) => cleanServer.listen(0, "127.0.0.1", resolve));
  const cleanPort = cleanServer.address().port;

  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const leakContext = await browser.newContext();
    const leakPageHandle = await leakContext.newPage();
    leakPageHandle.on("response", async (response) => {
      try {
        const body = await response.text();
        networkBodies.push({ url: response.url(), body });
      } catch {
        // Ignore opaque bodies.
      }
    });
    await leakPageHandle.goto(`http://127.0.0.1:${leakPort}/`, { waitUntil: "networkidle" });
    await leakPageHandle.waitForTimeout(200);
    const leakResult = await probeHostPage(leakPageHandle, [canary, LEAK_NAME, LEAK_KEY], networkBodies);
    await leakPageHandle.screenshot({ path: join(evidenceDir, "probe-self-test-leak.png"), fullPage: true });
    await leakContext.close();

    if (leakResult.findings.length === 0) {
      throw new Error("probe self-test failed: deliberate leak was not detected");
    }

    const cleanNetwork = [];
    const cleanContext = await browser.newContext();
    const cleanPageHandle = await cleanContext.newPage();
    cleanPageHandle.on("response", async (response) => {
      try {
        cleanNetwork.push({ url: response.url(), body: await response.text() });
      } catch {
        // Ignore opaque bodies.
      }
    });
    await cleanPageHandle.goto(`http://127.0.0.1:${cleanPort}/`, { waitUntil: "domcontentloaded" });
    const cleanOrigin = `http://127.0.0.1:${cleanPort}`;
    const hostVisibleNetwork = cleanNetwork.filter((entry) => entry.url.startsWith(cleanOrigin));
    const cleanResult = await probeHostPage(cleanPageHandle, [canary, LEAK_NAME, LEAK_KEY], hostVisibleNetwork);
    await cleanPageHandle.screenshot({ path: join(evidenceDir, "probe-self-test-clean.png"), fullPage: true });
    await cleanContext.close();

    const cleanFindings = cleanResult.findings.filter((f) => f.surface !== "iframe-document");
    // example.com may be unreachable; iframe presence is enough. A missing iframe is fine.
    if (cleanFindings.length > 0) {
      throw new Error(`probe self-test failed: clean page reported ${JSON.stringify(cleanFindings)}`);
    }

    const report = {
      status: "PASS",
      canary,
      leakFindings: leakResult.findings,
      cleanFindings: cleanResult.findings,
    };
    writeFileSync(join(evidenceDir, "probe-self-test.json"), JSON.stringify(report, null, 2));
    return report;
  } finally {
    await browser.close();
    leakServer.close();
    cleanServer.close();
  }
}

async function main() {
  const runRoot = process.env.GRAM_VERIFY_ROOT ?? "/tmp/gram-verify";
  const evidenceDir = process.argv[2];
  if (!evidenceDir) {
    console.error("usage: probe-self-test.mjs <evidenceDir>");
    process.exit(1);
  }
  mkdirSync(evidenceDir, { recursive: true });
  const report = await runProbeSelfTest({
    runRoot,
    evidenceDir,
    chromePath: process.env.GRAM_VERIFY_CHROME ?? "/usr/bin/google-chrome",
  });
  console.log(`PROBE SELF-TEST ${report.status}: caught ${report.leakFindings.length} leak surfaces`);
}

const isDirect = process.argv[1] && process.argv[1].endsWith("probe-self-test.mjs");
if (isDirect) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
