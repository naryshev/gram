import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import * as esbuild from "esbuild";

const webRoot = fileURLToPath(new URL("..", import.meta.url));
const dist = join(webRoot, "dist");
const projectId = process.env.VITE_REOWN_PROJECT_ID;
if (!projectId) {
  console.error("VITE_REOWN_PROJECT_ID is required for the embed Chromium e2e.");
  process.exit(1);
}

const walletBundle = await esbuild.build({
  entryPoints: [join(webRoot, "e2e/wallet-entry.js")],
  bundle: true,
  format: "iife",
  platform: "browser",
  write: false,
  logLevel: "silent",
  alias: {
    "@reown/walletkit": join(
      webRoot,
      "../../node_modules/.pnpm/@reown+walletkit@1.7.0_typescript@5.9.3_zod@4.6.7/node_modules/@reown/walletkit",
    ),
    "@walletconnect/core": join(
      webRoot,
      "../../node_modules/.pnpm/@walletconnect+core@2.23.7_typescript@5.9.3_zod@4.6.7/node_modules/@walletconnect/core",
    ),
  },
});
const walletJs = walletBundle.outputFiles[0].text;

const types = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
};

function send(res, status, body, type) {
  res.writeHead(status, { "content-type": type });
  res.end(body);
}

const app = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  let file = join(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
  if (url.pathname === "/embed" || url.pathname === "/embed/") file = join(dist, "embed.html");
  if (!existsSync(file) || statSync(file).isDirectory()) {
    send(res, 404, "missing", "text/plain");
    return;
  }
  send(res, 200, readFileSync(file), types[extname(file)] ?? "application/octet-stream");
});

function parentHtml(mode) {
  const once = mode === "once";
  return `<!doctype html>
<html>
  <body style="margin:0">
    <iframe id="embed" src="EMBED_SRC" style="width:480px;height:720px;border:0"></iframe>
    <script>window.__GRAM_E2E_PROJECT_ID__ = ${JSON.stringify(projectId)};</script>
    <script src="/e2e-wallet.js"></script>
    <script>
      window.__queries = 0;
      window.__answers = 0;
      window.__connects = 0;
      window.addEventListener("message", (event) => {
        const type = event.data && event.data.type;
        if (type === "hedera-iframe-query") {
          window.__queries += 1;
          if (${once ? "window.__answers > 0" : "false"}) return;
          window.__answers += 1;
          event.source.postMessage({
            type: "hedera-iframe-response",
            metadata: { id: "gram-e2e", name: "E2E Wallet" },
          }, "*");
        }
        if (type === "hedera-iframe-connect" && event.data.pairingString) {
          window.__connects += 1;
          Promise.resolve(window.__gramE2ePair(event.data.pairingString)).catch((error) => {
            window.__gramE2ePairError = String(error);
          });
        }
      });
    </script>
  </body>
</html>`;
}

const parent = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/e2e-wallet.js") {
    send(res, 200, walletJs, "text/javascript");
    return;
  }
  if (url.pathname === "/wrapper") {
    const inner = `<!doctype html><iframe src="http://127.0.0.1:${appPort}/embed" style="width:480px;height:720px;border:0"></iframe>`;
    const data = `data:text/html;base64,${Buffer.from(inner).toString("base64")}`;
    send(
      res,
      200,
      `<!doctype html><iframe src="${data}" style="width:520px;height:760px;border:0"></iframe>`,
      "text/html",
    );
    return;
  }
  const mode = url.searchParams.get("answers") === "repeat" ? "repeat" : "once";
  const margin = url.searchParams.get("margin") === "8" ? "8px" : "0";
  const referrerPolicy =
    url.searchParams.get("referrer") === "none" ? ' referrerpolicy="no-referrer"' : "";
  const html = parentHtml(mode)
    .replace("EMBED_SRC", `http://127.0.0.1:${appPort}/embed`)
    .replace('style="margin:0"', `style="margin:${margin}"`)
    .replace('border:0"', `border:0"${referrerPolicy}`);
  send(res, 200, html, "text/html");
});

let appPort = 0;
let parentPort = 0;
await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => parent.listen(0, "127.0.0.1", resolve));
appPort = app.address().port;
parentPort = parent.address().port;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function embedFrame(page) {
  const frame = page.frames().find((item) => item.url().includes("/embed"));
  if (!frame) throw new Error("embed frame missing");
  return frame;
}

async function waitEnabled(frame, name) {
  await frame.waitForFunction(
    (label) => {
      const button = [...document.querySelectorAll("button")].find(
        (item) => item.textContent === label,
      );
      return Boolean(button && !button.disabled);
    },
    name,
    { timeout: 4000 },
  );
}

const browser = await chromium.launch({ headless: true });
try {
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=once`, {
      waitUntil: "domcontentloaded",
    });
    const frame = await embedFrame(page);
    await frame.waitForSelector("button");
    const native = await frame.evaluate(() => "isVisible" in IntersectionObserverEntry.prototype);
    const initiallyDisabled = await frame.$eval("button", (button) => button.disabled);
    const started = Date.now();
    await waitEnabled(frame, "Connect");
    const elapsed = Date.now() - started;
    const opacity = await frame.$eval("button", (button) => getComputedStyle(button).opacity);
    record(
      "N1 Connect enables with native IntersectionObserver v2",
      native && initiallyDisabled && elapsed <= 2000 && opacity === "1",
      `native=${native} initiallyDisabled=${initiallyDisabled} enabledMs=${elapsed} opacity=${opacity}`,
    );
    await page.close();
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=once&margin=8`, {
      waitUntil: "networkidle",
    });
    const frame = await embedFrame(page);
    await waitEnabled(frame, "Connect");
    record("N4 8px parent margin still enables Connect", true, "enabled");
    await page.close();
  }

  async function pair(answers) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.on("pageerror", (error) => console.log("PAGEERROR", error.message));
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=${answers}`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(() => window.__gramE2eWalletReady === true, null, {
      timeout: 15000,
    });
    const frame = await embedFrame(page);
    await waitEnabled(frame, "Connect");
    await frame.getByRole("button", { name: "Connect" }).click();
    await waitEnabled(frame, "Confirm pairing");
    await frame.getByRole("button", { name: "Confirm pairing" }).click();
    try {
      await frame.getByText("0.0.1234").waitFor({ timeout: 20000 });
    } catch (cause) {
      const detail = await frame.evaluate(() => document.body.innerText);
      const wallet = await page.evaluate(() => ({
        ready: window.__gramE2eWalletReady === true,
        walletError: window.__gramE2eWalletError ?? null,
        pairError: window.__gramE2ePairError ?? null,
        queries: window.__queries,
        connects: window.__connects,
      }));
      throw new Error(`pairing did not finish: ${detail} ${JSON.stringify(wallet)}`, { cause });
    }
    const queries = await page.evaluate(() => window.__queries);
    const connects = await page.evaluate(() => window.__connects);
    await page.close();
    return { queries, connects };
  }

  {
    const once = await pair("once");
    record(
      "N2 parent answers once and pairing succeeds",
      once.queries === 1 && once.connects === 1,
      `queries=${once.queries} connects=${once.connects}`,
    );
  }
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    // Chromium exposes ancestorOrigins as a non-configurable own property, so
    // this route simulates a browser that does not provide the list.
    await page.route("**/assets/embed-*.js", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replaceAll("location.ancestorOrigins", "undefined");
      await route.fulfill({ response, body });
    });
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=once&referrer=none`, {
      waitUntil: "networkidle",
    });
    await page.waitForFunction(() => window.__gramE2eWalletReady === true, null, {
      timeout: 15000,
    });
    const frame = await embedFrame(page);
    const banner = await frame.$eval('[role="status"]', (node) => node.textContent ?? "");
    await waitEnabled(frame, "Connect");
    await frame.getByRole("button", { name: "Connect" }).click();
    await waitEnabled(frame, "Confirm pairing");
    await frame.getByRole("button", { name: "Confirm pairing" }).click();
    await frame.getByText(/Confirm that origin|Confirm pairing with/).waitFor({ timeout: 15000 });
    const revealed = await frame.$eval('[role="status"]', (node) => node.textContent ?? "");
    await waitEnabled(frame, "Confirm pairing");
    await frame.getByRole("button", { name: "Confirm pairing" }).click();
    await frame.getByText("0.0.1234").waitFor({ timeout: 20000 });
    const queries = await page.evaluate(() => window.__queries);
    record(
      "R2-1 unknown parent answers once and the second Confirm pairs",
      banner.includes("unknown app") &&
        revealed.includes(`127.0.0.1:${parentPort}`) &&
        queries === 1,
      `banner=${banner} revealed=${revealed} queries=${queries}`,
    );
    await page.close();
  }

  {
    const repeat = await pair("repeat");
    record(
      "N2 parent answers repeatedly and pairing succeeds",
      repeat.queries === 1 && repeat.connects === 1,
      `queries=${repeat.queries} connects=${repeat.connects}`,
    );
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=once`, { waitUntil: "networkidle" });
    const frame = await embedFrame(page);
    await waitEnabled(frame, "Connect");
    await frame.evaluate(() => document.querySelector("button").click());
    const stillConsent = await frame.getByRole("button", { name: "Connect" }).count();
    record("B1 script click is ignored", stillConsent === 1, `connectButtons=${stillConsent}`);
    await page.close();
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.setContent(`<!doctype html>
      <body style="margin:0">
        <iframe id="embed" src="http://127.0.0.1:${appPort}/embed" style="position:absolute;left:40px;top:40px;width:480px;height:720px;border:0"></iframe>
        <div id="overlay" style="position:absolute;left:40px;top:40px;width:480px;height:720px;background:rgba(255,255,255,0.01)"></div>
      </body>`);
    const frame = await embedFrame(page);
    await page.waitForTimeout(1200);
    const disabled = await frame.$eval("button", (button) => button.disabled);
    await page.mouse.click(80, 420);
    const stillConsent = await frame.getByRole("button", { name: "Connect" }).count();
    record(
      "B1 transparent overlay cannot pass consent",
      disabled && stillConsent === 1,
      `disabled=${disabled} connectButtons=${stillConsent}`,
    );
    await page.close();
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.setContent(`<!doctype html>
      <body style="margin:0">
        <iframe id="embed" src="http://127.0.0.1:${appPort}/embed" style="position:absolute;left:40px;top:40px;width:480px;height:720px;border:0"></iframe>
        <div id="overlay" style="position:absolute;left:40px;top:40px;width:480px;height:720px;pointer-events:none;background:rgba(0,0,0,0.01)"></div>
      </body>`);
    const frame = await embedFrame(page);
    await page.waitForTimeout(1200);
    const disabled = await frame.$eval("button", (button) => button.disabled);
    record(
      "B1 pointer-events-through overlay keeps Connect disabled",
      disabled,
      `disabled=${disabled}`,
    );
    await page.close();
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=once`, { waitUntil: "networkidle" });
    const frame = await embedFrame(page);
    await waitEnabled(frame, "Connect");
    await page.$eval("#embed", (iframe) => {
      iframe.style.position = "absolute";
      iframe.style.top = "-680px";
    });
    await page.waitForTimeout(400);
    const disabledAfterMove = await frame.$eval("button", (button) => button.disabled);
    record(
      "B1 moving the iframe resets the dwell",
      disabledAfterMove,
      `disabled=${disabledAfterMove}`,
    );
    await page.close();
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${parentPort}/?answers=once`, { waitUntil: "networkidle" });
    const frame = await embedFrame(page);
    await waitEnabled(frame, "Connect");
    // This VM keeps background tabs visible, so drive the same visibilitychange
    // path Chromium uses when a tab is hidden.
    await frame.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await page.waitForTimeout(200);
    const disabled = await frame.$eval("button", (button) => button.disabled);
    record("B1 hidden tab disables Connect", disabled, `disabled=${disabled}`);
    await frame.evaluate(() => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("blur"));
    });
    await waitEnabled(frame, "Connect");
    record("R2-2 Connect re-enables after the tab is shown again", true, "enabled");
    await page.close();
  }

  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(`http://127.0.0.1:${parentPort}/wrapper`, { waitUntil: "networkidle" });
    await page.waitForTimeout(800);
    const frame = page.frames().find((item) => item.url().includes("/embed"));
    const banner = await frame.$eval('[role="status"]', (node) => node.textContent ?? "");
    await waitEnabled(frame, "Connect");
    await frame.getByRole("button", { name: "Connect" }).click();
    await waitEnabled(frame, "Confirm pairing");
    await frame.getByRole("button", { name: "Confirm pairing" }).click();
    await page.waitForTimeout(500);
    const after = await frame.$eval('[role="status"]', (node) => node.textContent ?? "");
    record(
      "N3 opaque wrapper keeps the outer origin label",
      banner.includes(`127.0.0.1:${parentPort}`) &&
        !banner.includes("unknown app") &&
        after.includes(`127.0.0.1:${parentPort}`) &&
        !after.includes("unknown app"),
      `${banner} | after confirm: ${after}`,
    );
    await page.close();
  }
} finally {
  await browser.close();
  app.close();
  parent.close();
}

const failed = results.filter((item) => !item.ok);
console.log(`e2e ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
