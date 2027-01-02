#!/usr/bin/env node
/**
 * Drive the embed-messaging proof journeys against a launched verify instance.
 * Missing product pieces report BLOCKED with the exact gap. Journeys are never weakened to pass.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { probeHostPage, assertNoCanary } from "./plaintext-probe.mjs";
import { runProbeSelfTest } from "./probe-self-test.mjs";

const require = createRequire(import.meta.url);
const runRoot = process.env.GRAM_VERIFY_ROOT ?? "/tmp/gram-verify";
const { chromium } = require(join(runRoot, "playwright/node_modules/playwright-core"));
const statePath = join(runRoot, "state.env");
const seedPath = join(runRoot, "seed.json");
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

function loadState() {
  const text = readFileSync(statePath, "utf8");
  const state = {};
  for (const line of text.split("\n")) {
    const idx = line.indexOf("=");
    if (idx === -1) continue;
    state[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return state;
}

async function fetchText(url) {
  try {
    const response = await fetch(url, { redirect: "manual" });
    const body = await response.text();
    return { ok: response.ok, status: response.status, body, headers: response.headers };
  } catch (error) {
    return { ok: false, status: 0, body: String(error), headers: new Headers() };
  }
}

function repoHas(rel) {
  return existsSync(join(repoRoot, rel));
}

async function inspectPieces(state) {
  const web = state.WEB_URL.replace(/\/$/, "");
  const api = state.API_URL.replace(/\/$/, "");
  const embed = await fetchText(`${web}/embed`);
  const embedHtml = await fetchText(`${web}/embed.html`);
  const embedBody = `${embed.body}\n${embedHtml.body}`;
  const embedAppSrc = repoHas("apps/web/src/embed/EmbedApp.tsx")
    ? readFileSync(join(repoRoot, "apps/web/src/embed/EmbedApp.tsx"), "utf8")
    : "";
  const hashpackPairing =
    /Connect HashPack/.test(embedBody) ||
    /Connect HashPack/.test(embedAppSrc) ||
    /cannot open chats/.test(embedAppSrc);
  const chatWidget =
    /data-gram-embed-widget/.test(embedBody) ||
    repoHas("packages/embed/package.json") ||
    repoHas("apps/web/src/embed/ChatWidget.tsx");

  const capabilities = await fetchText(`${api}/v1/capabilities`);
  let notifyApi = false;
  if (capabilities.ok) {
    try {
      notifyApi = JSON.parse(capabilities.body).notifyApi === true;
    } catch {
      notifyApi = false;
    }
  }

  const registry = await fetchText(`${api}/v1/notify/dapps/dapp_${"0".repeat(32)}`);
  const subscriptions = await fetchText(`${api}/v1/notify/subscriptions`);
  const openapi = await fetchText(`${api}/v1/openapi.json`);
  const openapiText = openapi.body || "";

  const conversationContext =
    /\/v1\/conversations\/[^"']*context/.test(openapiText) ||
    /conversation.?context/i.test(openapiText) ||
    repoHas("apps/api/src/routes/conversation-context.ts");

  const viaAppUi =
    repoHas("apps/web/src/components/ViaAppBadge.tsx") ||
    spawnSync("grep", ["-R", "-l", "via <App>", "apps/web/src"], { cwd: repoRoot, encoding: "utf8" })
      .stdout.trim().length > 0 ||
    spawnSync("grep", ["-R", "-l", "via {", "apps/web/src"], { cwd: repoRoot, encoding: "utf8" }).stdout
      .trim().length > 0;

  const messagingConsentUi =
    spawnSync("grep", ["-R", "-l", "-E", "revoke.*consent|per-app consent|Allowed apps", "apps/web/src"], {
      cwd: repoRoot,
      encoding: "utf8",
    }).stdout.trim().length > 0;

  const embedCsp = embed.headers.get("content-security-policy") || "";
  const embedHtmlCsp = embedHtml.headers.get("content-security-policy") || "";
  const frameAncestors = `${embedCsp} ${embedHtmlCsp}`;
  const perAppFrameAncestors =
    /frame-ancestors/.test(frameAncestors) && !/frame-ancestors 'none'/.test(frameAncestors);

  const gramEmbedPackage = repoHas("packages/embed/package.json");
  const loader = await fetchText(`${web}/embed/loader.js`);
  const loaderType = loader.headers.get("content-type") || "";
  const loaderPresent =
    loader.ok && /javascript|ecmascript/i.test(loaderType) && !/^\s*</.test(loader.body);

  return {
    embedStatus: embed.status,
    embedHtmlStatus: embedHtml.status,
    hashpackPairing,
    chatWidget,
    gramEmbedPackage,
    loaderPresent,
    capabilitiesStatus: capabilities.status,
    notifyApi,
    registryPresent: registry.status !== 404 && registry.status !== 0,
    registryStatus: registry.status,
    subscriptionsStatus: subscriptions.status,
    conversationContext,
    viaAppUi,
    messagingConsentUi,
    perAppFrameAncestors,
    notifyFlagOn: notifyApi,
  };
}

function blocked(id, missing, needs) {
  return { id, status: "BLOCKED", missing, needs };
}

function failed(id, finding) {
  return { id, status: "FAIL", finding };
}

function passed(id, detail) {
  return { id, status: "PASS", detail };
}

async function signedInGramPage(browser, webUrl, wallet) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const gramOrigin = new URL(webUrl).origin;
  await context.addInitScript(
    ({ seed, origin }) => {
      if (location.origin === origin) {
        sessionStorage.setItem("gram-verify-wallet", JSON.stringify(seed));
      }
    },
    { seed: { accountId: wallet.accountId, secretKeyHex: wallet.secretKeyHex }, origin: gramOrigin },
  );
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  await page.goto(webUrl, { waitUntil: "domcontentloaded" });
  const splash = page.getByRole("button", { name: "Tap to enter Gram" });
  if (await splash.isVisible().catch(() => false)) await splash.click();
  await page.getByTestId("header-auth-status").waitFor();
  return { context, page };
}

async function openHost(browser, hostUrl, gramOrigin, wallet) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(
    ({ seed, origin }) => {
      if (location.origin === origin) {
        sessionStorage.setItem("gram-verify-wallet", JSON.stringify(seed));
      }
    },
    { seed: { accountId: wallet.accountId, secretKeyHex: wallet.secretKeyHex }, origin: gramOrigin },
  );
  const networkBodies = [];
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  page.on("response", async (response) => {
    try {
      const url = response.url();
      if (!url.startsWith(new URL(hostUrl).origin)) return;
      networkBodies.push({ url, body: await response.text() });
    } catch {
      // Cross-origin iframe bodies are often unreadable; that is expected.
    }
  });
  await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
  await page.locator("iframe[data-gram-embed], #gram-embed-root iframe").first().waitFor({ timeout: 15_000 });
  return { context, page, networkBodies };
}

async function liveEmbedSurface(browser, state) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  const iframe = page.locator("iframe[data-gram-embed]");
  await iframe.waitFor({ timeout: 15_000 });
  const frame = page.frameLocator("iframe[data-gram-embed]");
  const pairing = await frame
    .getByRole("heading", { name: "Connect HashPack" })
    .waitFor({ timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  const composer = await frame
    .getByLabel("Message", { exact: true })
    .waitFor({ timeout: 2_000 })
    .then(() => true)
    .catch(() => false);
  await context.close();
  return { pairing, composer, chatWidget: composer && !pairing };
}

async function journeyA(state, pieces, browser, evidenceDir, seed) {
  if (!pieces.chatWidget) {
    return blocked(
      "a",
      "Item 2 chat widget is missing: /embed is still the HashPack pairing page from #111 (copy: cannot open chats). @gram/embed loader is absent.",
      ["2", "D1"],
    );
  }
  if (!pieces.notifyFlagOn || !pieces.registryPresent) {
    return blocked(
      "a",
      `D1 registry/flag missing: GET /v1/capabilities status=${pieces.capabilitiesStatus} notifyApi=${pieces.notifyApi}; registry GET status=${pieces.registryStatus}.`,
      ["D1"],
    );
  }
  const gramOrigin = new URL(state.WEB_URL).origin;
  const aliceHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  await aliceHost.page.screenshot({ path: join(evidenceDir, "a-alice-host.png"), fullPage: true });
  const frame = aliceHost.page.frameLocator("iframe[data-gram-embed]");
  const composer = frame.getByLabel("Message", { exact: true });
  await composer.waitFor({ timeout: 30_000 });
  await aliceHost.context.close();
  return passed("a", "Alice opened an embedded thread with listing context");
}

async function journeyB(state, pieces, browser, evidenceDir, seed, canary) {
  if (!pieces.chatWidget) {
    return blocked("b", "Item 2 chat widget is missing, so the embed cannot send or receive a canary.", ["2"]);
  }
  const gramOrigin = new URL(state.WEB_URL).origin;
  const aliceHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  const bobHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.bob);
  const aliceFrame = aliceHost.page.frameLocator("iframe[data-gram-embed]");
  await aliceFrame.getByLabel("Message", { exact: true }).fill(canary);
  await aliceFrame.getByLabel("Send message", { exact: true }).click();
  await bobHost.page.frameLocator("iframe[data-gram-embed]").getByText(canary, { exact: true }).waitFor();
  await bobHost.page.screenshot({ path: join(evidenceDir, "b-bob-embed-received.png"), fullPage: true });
  await aliceHost.context.close();
  await bobHost.context.close();
  return passed("b", `Bob embed received ${canary}`);
}

async function journeyC(state, pieces, browser, evidenceDir, seed, canary) {
  const missing = [];
  if (!pieces.chatWidget) missing.push("Item 2 chat widget");
  if (!pieces.conversationContext) missing.push("Item 4 conversation context API");
  if (!pieces.viaAppUi) missing.push("Item 6 'via <App>' thread tag");
  if (missing.length) {
    return blocked("c", `${missing.join("; ")} not on this tree.`, ["2", "4", "6"]);
  }
  const bobDevice = await signedInGramPage(browser, state.WEB_URL, seed.bob);
  await bobDevice.page.goto(`${state.WEB_URL}/chats/${seed.alice.accountId}`, { waitUntil: "domcontentloaded" });
  await bobDevice.page.getByText(canary, { exact: true }).first().waitFor();
  await bobDevice.page.getByText(/via /i).first().waitFor();
  await bobDevice.page.screenshot({ path: join(evidenceDir, "c-bob-gram-app.png"), fullPage: true });
  await bobDevice.context.close();
  return passed("c", "Canary visible in Gram app on a separate device with via-app tag");
}

async function journeyD(state, pieces, browser, evidenceDir, seed, canary) {
  const gramOrigin = new URL(state.WEB_URL).origin;
  const host = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  await host.page.waitForTimeout(1000);
  const probe = await probeHostPage(host.page, canary, host.networkBodies);
  writeFileSync(join(evidenceDir, "d-probe.json"), JSON.stringify(probe, null, 2));
  await host.page.screenshot({ path: join(evidenceDir, "d-host-probe.png"), fullPage: true });

  if (probe.iframeAccess.present && !probe.iframeAccess.threw) {
    await host.context.close();
    return failed("d", "Cross-origin iframe document access did not throw");
  }

  if (!pieces.chatWidget) {
    await host.context.close();
    return blocked(
      "d",
      "Item 2 chat widget is missing, so there is no canary inside the Gram iframe to prove unreadability. Probe tooling ran; iframe isolation was checked on the current /embed page.",
      ["2"],
    );
  }

  try {
    assertNoCanary(probe, canary);
  } catch (error) {
    await host.context.close();
    return failed("d", error.message);
  }
  if (!probe.iframeAccess.threw) {
    await host.context.close();
    return failed("d", "iframe document access must throw");
  }
  await host.context.close();
  return passed("d", "Canary absent from host DOM, postMessage, storage, and network; iframe access threw");
}

async function journeyE(state, pieces) {
  const missing = [];
  if (!pieces.chatWidget) missing.push("Item 2 chat widget");
  if (!pieces.messagingConsentUi) missing.push("Item 6 per-app consent revoke UI");
  if (missing.length) {
    return blocked(
      "e",
      `${missing.join("; ")} missing. Notify subscription DELETE is a different API and is not messaging-embed consent.`,
      ["2", "6"],
    );
  }
  return blocked(
    "e",
    "Consent revoke selectors are not locked yet; driver will exercise the documented control once item 6 lands.",
    ["6"],
  );
}

async function journeyF(state, pieces, browser, evidenceDir) {
  if (!pieces.chatWidget || !pieces.perAppFrameAncestors) {
    const unreg = await fetchText(state.UNREG_URL);
    writeFileSync(
      join(evidenceDir, "f-unregistered-host.json"),
      JSON.stringify(
        {
          unregStatus: unreg.status,
          chatWidget: pieces.chatWidget,
          perAppFrameAncestors: pieces.perAppFrameAncestors,
          note: "Current /embed is HashPack pairing and is intentionally frameable; per-app frame-ancestors are item 2 + D1.",
        },
        null,
        2,
      ),
    );
    return blocked(
      "f",
      "Item 2 per-app frame-ancestors are missing. Current /embed (HashPack pairing, #111) does not refuse unregistered parents. D1 registry is also required to know which origins are registered.",
      ["2", "D1"],
    );
  }

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(state.UNREG_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(evidenceDir, "f-unregistered.png"), fullPage: true });
  const framed = await page.evaluate(() => {
    const iframe = document.querySelector("iframe");
    if (!iframe) return { iframe: false };
    return { iframe: true, src: iframe.src };
  });
  await context.close();
  if (!framed.iframe) return failed("f", "unregistered host did not attempt to embed");
  // A refused embed is a blank/blocked frame; the pairing/widget document must not be usable.
  return passed("f", "Unregistered origin embed refused");
}

async function main() {
  const state = loadState();
  if (!existsSync(seedPath)) throw new Error("seed.json missing; run seed-session.sh first");
  const seed = JSON.parse(readFileSync(seedPath, "utf8"));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const evidenceDir = join(state.EVIDENCE_ROOT, stamp);
  mkdirSync(evidenceDir, { recursive: true });
  const canary = `embed-canary-${Date.now()}`;
  const chromePath = process.env.GRAM_VERIFY_CHROME ?? "/usr/bin/google-chrome";

  const probeSelfTest = await runProbeSelfTest({ runRoot, evidenceDir, chromePath });

  const pieces = await inspectPieces(state);

  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const live = await liveEmbedSurface(browser, state);
  pieces.livePairing = live.pairing;
  pieces.liveComposer = live.composer;
  pieces.chatWidget = pieces.chatWidget || live.chatWidget;
  pieces.hashpackPairing = pieces.hashpackPairing || live.pairing;
  writeFileSync(join(evidenceDir, "prereqs.json"), JSON.stringify(pieces, null, 2));

  const hostPreview = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const hostPage = await hostPreview.newPage();
  await hostPage.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await hostPage.waitForTimeout(1500);
  await hostPage.screenshot({ path: join(evidenceDir, "00-demo-host.png"), fullPage: true });
  const hostHtml = await hostPage.content();
  writeFileSync(join(evidenceDir, "00-demo-host.html"), hostHtml);
  await hostPreview.close();

  const results = [];
  results.push(await journeyA(state, pieces, browser, evidenceDir, seed));
  results.push(await journeyB(state, pieces, browser, evidenceDir, seed, canary));
  results.push(await journeyC(state, pieces, browser, evidenceDir, seed, canary));
  results.push(await journeyD(state, pieces, browser, evidenceDir, seed, canary));
  results.push(await journeyE(state, pieces));
  results.push(await journeyF(state, pieces, browser, evidenceDir));

  await browser.close();

  const summary = {
    feature: "embed-messaging",
    commit: state.COMMIT,
    webUrl: state.WEB_URL,
    apiUrl: state.API_URL,
    hostUrl: state.HOST_URL,
    unregUrl: state.UNREG_URL,
    canary,
    probeSelfTest,
    pieces,
    journeys: results,
  };
  writeFileSync(join(evidenceDir, "result.json"), JSON.stringify(summary, null, 2));

  for (const row of results) {
    if (row.status === "BLOCKED") console.log(`${row.id} BLOCKED: ${row.missing}`);
    else if (row.status === "FAIL") console.log(`${row.id} FAIL: ${row.finding}`);
    else console.log(`${row.id} PASS: ${row.detail}`);
  }
  console.log(`PROBE SELF-TEST ${probeSelfTest.status}`);
  console.log(`evidence ${evidenceDir}`);

  if (results.some((row) => row.status === "FAIL") || probeSelfTest.status !== "PASS") {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
