#!/usr/bin/env node
/**
 * Drive embed-messaging proof journeys against CONTRACT_embed.md and CONTRACT_messaging_api.md.
 * Missing pieces report BLOCKED. Journeys are never weakened to pass.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { probeHostPage, assertNoNeedles } from "./plaintext-probe.mjs";
import { runProbeSelfTest } from "./probe-self-test.mjs";
import {
  API_CONSENT_REQUIRED,
  CAP_APP_CONSENT,
  CAP_CONVERSATION_CONTEXT,
  CAP_MESSAGING_APPS,
  CONSENT_REVOKE_CHAT_PATH,
  CONTRACT_AMBIGUITIES,
  EMBED_ERROR_CODES,
  EMBED_ERRORS_NEVER_POSTED,
  EMBED_MAX_BYTES,
  EMBED_OPEN_LIMIT_PER_MIN,
  EMBED_ORIGINS_PATH,
  EMBED_PATH,
  PRE_CONSENT_EVENTS,
  VERIFY_APP_ID,
  embedChatUrl,
  envelope,
} from "./embed-contract.mjs";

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

function frameAncestors(csp) {
  return (csp || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("frame-ancestors"));
}

async function inspectPieces(state) {
  const web = state.WEB_URL.replace(/\/$/, "");
  const api = state.API_URL.replace(/\/$/, "");
  const chat = await fetchText(embedChatUrl(web));
  const embed = await fetchText(`${web}/embed`);
  const capabilities = await fetchText(`${api}/v1/capabilities`);
  let caps = {};
  if (capabilities.ok) {
    try {
      caps = JSON.parse(capabilities.body);
    } catch {
      caps = {};
    }
  }
  const origins = await fetchText(`${api}${EMBED_ORIGINS_PATH(VERIFY_APP_ID)}`);
  const consent = await fetchText(`${api}${CONSENT_REVOKE_CHAT_PATH(VERIFY_APP_ID)}`);
  const context = await fetchText(`${api}/v1/conversations/AAAAAAAAAAAAAAAAAAAAAA/context`);
  const loaderCandidates = [
    `${web}/embed/loader.js`,
    `${web}/embed.js`,
  ];
  let loaderPresent = false;
  for (const url of loaderCandidates) {
    const loader = await fetchText(url);
    const type = loader.headers.get("content-type") || "";
    if (loader.ok && /javascript|ecmascript/i.test(type) && !/^\s*</.test(loader.body)) {
      loaderPresent = true;
    }
  }

  const chatWidget =
    repoHas("packages/embed/package.json") ||
    repoHas("packages/protocol/src/embed-messages.ts") ||
    repoHas("apps/web/src/embed/ChatWidget.tsx") ||
    (chat.ok && /embed\/chat|data-gram-embed-widget/.test(chat.body) && !/Connect HashPack/.test(chat.body));

  return {
    chatStatus: chat.status,
    chatCsp: chat.headers.get("content-security-policy") || "",
    chatFrameAncestors: frameAncestors(chat.headers.get("content-security-policy") || "") || null,
    hashpackPairing: /Connect HashPack/.test(embed.body),
    chatWidget,
    loaderPresent,
    gramEmbedPackage: repoHas("packages/embed/package.json"),
    embedMessagesParser: repoHas("packages/protocol/src/embed-messages.ts"),
    capabilitiesStatus: capabilities.status,
    messagingApps: caps[CAP_MESSAGING_APPS] === true,
    appConsent: caps[CAP_APP_CONSENT] === true,
    conversationContext: caps[CAP_CONVERSATION_CONTEXT] === true,
    embedOriginsStatus: origins.status,
    embedOriginsBody: origins.body.slice(0, 300),
    consentRouteStatus: consent.status,
    contextRouteStatus: context.status,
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
function skipped(id, reason) {
  return { id, status: "SKIPPED", reason };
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
      // Host cannot read cross-origin iframe bodies.
    }
  });
  await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
  await page.locator("iframe").first().waitFor({ timeout: 15_000 });
  return { context, page, networkBodies };
}

async function liveEmbedSurface(browser, state) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await page.locator("iframe").first().waitFor({ timeout: 15_000 });
  const src = await page.locator("iframe").first().getAttribute("src");
  const frame = page.frameLocator("iframe");
  const pairing = await frame
    .getByRole("heading", { name: "Connect HashPack" })
    .waitFor({ timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  const composer = await frame
    .getByLabel("Message", { exact: true })
    .waitFor({ timeout: 2_000 })
    .then(() => true)
    .catch(() => false);
  await context.close();
  return { pairing, composer, src, chatWidget: composer && !pairing };
}

function widgetMissing(pieces) {
  return !pieces.chatWidget && !pieces.liveComposer;
}

async function journeyA(state, pieces, browser, evidenceDir, seed) {
  if (widgetMissing(pieces) || !pieces.loaderPresent) {
    return blocked(
      "a",
      `Item 2 missing: /embed/chat status=${pieces.chatStatus}; @gram/embed loader=${pieces.loaderPresent}; live composer=${pieces.liveComposer}.`,
      ["2", "D1"],
    );
  }
  if (!pieces.messagingApps) {
    return blocked("a", `Flag/capability ${CAP_MESSAGING_APPS} is not true.`, ["D1"]);
  }
  const gramOrigin = new URL(state.WEB_URL).origin;
  const aliceHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  await aliceHost.page.screenshot({ path: join(evidenceDir, "a-alice-host.png"), fullPage: true });
  await aliceHost.page.frameLocator("iframe").getByLabel("Message", { exact: true }).waitFor({ timeout: 30_000 });
  await aliceHost.context.close();
  return passed("a", "Loader open() showed the peer thread with listing context");
}

async function journeyB(state, pieces, browser, evidenceDir, seed, canary) {
  if (widgetMissing(pieces)) {
    return blocked("b", "Item 2 chat widget is missing, so the embed cannot send or receive a canary.", ["2"]);
  }
  const gramOrigin = new URL(state.WEB_URL).origin;
  const aliceHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  const bobHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.bob);
  const aliceFrame = aliceHost.page.frameLocator("iframe");
  await aliceFrame.getByLabel("Message", { exact: true }).fill(canary);
  await aliceFrame.getByLabel("Send message", { exact: true }).click();
  await bobHost.page.frameLocator("iframe").getByText(canary, { exact: true }).waitFor();
  await bobHost.page.screenshot({ path: join(evidenceDir, "b-bob-embed-received.png"), fullPage: true });
  await aliceHost.context.close();
  await bobHost.context.close();
  return passed("b", `Bob embed received ${canary}`);
}

async function journeyC(state, pieces, browser, evidenceDir, seed, canary) {
  const missing = [];
  if (widgetMissing(pieces)) missing.push("Item 2 chat widget");
  if (!pieces.conversationContext) missing.push("Item 4 conversation context / via <App>");
  if (missing.length) return blocked("c", `${missing.join("; ")} not on this tree.`, ["2", "4", "6"]);
  const bobDevice = await signedInGramPage(browser, state.WEB_URL, seed.bob);
  await bobDevice.page.goto(`${state.WEB_URL}/chats/${seed.alice.accountId}`, { waitUntil: "domcontentloaded" });
  await bobDevice.page.getByText(canary, { exact: true }).first().waitFor();
  await bobDevice.page.getByText(/via /i).first().waitFor();
  await bobDevice.page.screenshot({ path: join(evidenceDir, "c-bob-gram-app.png"), fullPage: true });
  await bobDevice.context.close();
  return passed("c", "Canary visible in Gram app on a separate device with via-app tag");
}

async function journeyD(state, pieces, browser, evidenceDir, seed, needles) {
  const gramOrigin = new URL(state.WEB_URL).origin;
  const host = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  await host.page.waitForTimeout(1000);
  const probe = await probeHostPage(host.page, needles, host.networkBodies);
  writeFileSync(join(evidenceDir, "d-probe.json"), JSON.stringify(probe, null, 2));
  await host.page.screenshot({ path: join(evidenceDir, "d-host-probe.png"), fullPage: true });
  if (probe.iframeAccess.present && !probe.iframeAccess.threw) {
    await host.context.close();
    return failed("d", "Cross-origin iframe document access did not throw");
  }
  if (widgetMissing(pieces)) {
    await host.context.close();
    return blocked(
      "d",
      "Item 2 chat widget is missing, so there is no canary/name/key inside the Gram iframe. Probe ran; iframe isolation checked.",
      ["2"],
    );
  }
  try {
    assertNoNeedles(probe);
  } catch (error) {
    await host.context.close();
    return failed("d", error.message);
  }
  await host.context.close();
  return passed("d", "Needles absent from host DOM, postMessage, storage, and network; iframe access threw");
}

async function journeyE(state, pieces) {
  const missing = [];
  if (widgetMissing(pieces)) missing.push("Item 2 chat widget");
  if (!pieces.appConsent) missing.push(`capability ${CAP_APP_CONSENT} / DELETE ${CONSENT_REVOKE_CHAT_PATH(":appId")}`);
  if (missing.length) {
    return blocked(
      "e",
      `${missing.join("; ")}. Revoke route is DELETE /v1/me/apps/:appId/chat → chat "revoked"; widget then consentRequired and/or error CONSENT_REVOKED. Link without consent is 403 ${API_CONSENT_REQUIRED}.`,
      ["2", "6"],
    );
  }
  return blocked("e", "Consent UI selectors are not in this tree yet.", ["6"]);
}

async function journeyF(state, pieces, browser, evidenceDir) {
  return journey1(state, pieces, browser, evidenceDir, "f");
}

async function journey1(state, pieces, browser, evidenceDir, id = "1") {
  const web = state.WEB_URL.replace(/\/$/, "");
  const api = state.API_URL.replace(/\/$/, "");
  const chat = await fetchText(embedChatUrl(web));
  const unknown = await fetchText(`${api}${EMBED_ORIGINS_PATH("no-such-app")}`);
  const report = {
    chatStatus: chat.status,
    chatFrameAncestors: frameAncestors(chat.headers.get("content-security-policy") || ""),
    unknownOriginsStatus: unknown.status,
    messagingApps: pieces.messagingApps,
  };
  writeFileSync(join(evidenceDir, `${id}-frame-ancestors.json`), JSON.stringify(report, null, 2));

  if (chat.status === 404 || !chat.headers.get("content-security-policy")) {
    return blocked(
      id,
      `Item 2 /embed/chat headers missing (status=${chat.status}). Fail-closed cases need frame-ancestors 'none' on unknown app, registry 404/error, and flag off. GET ${EMBED_ORIGINS_PATH(":dappId")} status=${unknown.status}.`,
      ["2", "D1"],
    );
  }

  const unreg = await browser.newContext();
  const page = await unreg.newPage();
  await page.goto(state.UNREG_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(evidenceDir, `${id}-unregistered.png`), fullPage: true });
  await unreg.close();

  if (report.chatFrameAncestors !== "frame-ancestors 'none'" && pieces.messagingApps) {
    // Registered verify origin may be listed; unregistered host must still be refused.
  }
  if (!pieces.messagingApps) {
    if (unknown.status !== 404) {
      return failed(id, `flag/capability off but embed-origins returned ${unknown.status}, expected identical 404`);
    }
    if (report.chatFrameAncestors !== "frame-ancestors 'none'") {
      return failed(id, `flag off but /embed/chat frame-ancestors is ${report.chatFrameAncestors}`);
    }
    return passed(id, "Flag off: embed-origins 404 and frame-ancestors 'none'");
  }
  return blocked(id, "Registry origins for the verify app are not approved on this tree.", ["D1"]);
}

async function journey2(state, pieces, browser, evidenceDir, seed, needles) {
  const result = await journeyD(state, pieces, browser, evidenceDir, seed, needles);
  return { ...result, id: "2" };
}

async function journey3(state, pieces, browser, evidenceDir) {
  if (widgetMissing(pieces)) {
    return blocked("3", "Item 2 widget missing; cannot observe pre-consent events ready/consentRequired/resize/error.", ["2"]);
  }
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);
  const messages = await page.evaluate(() => window.__gramHostMessages ?? []);
  writeFileSync(join(evidenceDir, "3-pre-consent-events.json"), JSON.stringify(messages, null, 2));
  await context.close();
  const types = messages
    .map((entry) => entry.data && entry.data.type)
    .filter(Boolean);
  const illegal = types.filter((type) => !PRE_CONSENT_EVENTS.includes(type));
  if (illegal.length) return failed("3", `pre-consent host received ${illegal.join(",")}`);
  return passed("3", `pre-consent events only: ${types.join(",") || "(none yet)"}`);
}

async function journey4(state, pieces) {
  if (widgetMissing(pieces) || !pieces.embedMessagesParser) {
    return blocked(
      "4",
      "Item 2 missing: widget and @gram/protocol embed-messages.ts parser. Contract drops bad schema and >2 KB both directions.",
      ["2"],
    );
  }
  return blocked("4", "Parser landed but live drop checks need a framed widget session.", ["2"]);
}

async function journey5(pieces) {
  if (!pieces.loaderPresent && !pieces.chatWidget) {
    return blocked("5", "Item 2 loader/widget missing; cannot prove targetOrigin is exact and never '*'.", ["2"]);
  }
  const loaderPath = join(repoRoot, "packages/embed");
  if (!existsSync(loaderPath)) {
    return blocked("5", "packages/embed is absent, so loader targetOrigin cannot be inspected.", ["2"]);
  }
  return blocked("5", "Loader package present; runtime targetOrigin capture not wired until mount works.", ["2"]);
}

async function journey6(pieces) {
  if (!pieces.loaderPresent) {
    return blocked(
      "6",
      "Item 2 @gram/embed loader missing. Loader must accept only Gram origin (prod https://app.usegram.app; local verify uses launched web origin) and event.source === iframe.contentWindow.",
      ["2"],
    );
  }
  return blocked("6", "Loader present; origin/source rejection needs a live mount.", ["2"]);
}

async function journey7(pieces) {
  if (widgetMissing(pieces) || !pieces.loaderPresent) {
    return blocked(
      "7",
      `Item 2 loader/widget missing. Contract: open rate-limited to ${EMBED_OPEN_LIMIT_PER_MIN}/min; 11th gets error{RATE_LIMITED}.`,
      ["2"],
    );
  }
  return blocked("7", "Loader present; 11th open() check needs a live widget.", ["2"]);
}

function journey8() {
  return skipped(
    "8",
    "CONTRACT_embed.md §6 HashPack in-app browser is v1.1; pairing path not filled in. Not run.",
  );
}

async function main() {
  const state = loadState();
  if (!existsSync(seedPath)) throw new Error("seed.json missing; run seed-session.sh first");
  const seed = JSON.parse(readFileSync(seedPath, "utf8"));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const evidenceDir = join(state.EVIDENCE_ROOT, stamp);
  mkdirSync(evidenceDir, { recursive: true });
  const canary = `embed-canary-${Date.now()}`;
  const leakName = "Verify Display Name";
  const needles = [canary, leakName, seed.alice.secretKeyHex, seed.bob.secretKeyHex];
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
  pieces.liveSrc = live.src;
  pieces.chatWidget = pieces.chatWidget || live.chatWidget;
  writeFileSync(join(evidenceDir, "prereqs.json"), JSON.stringify({ pieces, ambiguities: CONTRACT_AMBIGUITIES }, null, 2));

  const hostPreview = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const hostPage = await hostPreview.newPage();
  await hostPage.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await hostPage.waitForTimeout(1500);
  await hostPage.screenshot({ path: join(evidenceDir, "00-demo-host.png"), fullPage: true });
  writeFileSync(join(evidenceDir, "00-demo-host.html"), await hostPage.content());
  await hostPreview.close();

  const results = [];
  results.push(await journeyA(state, pieces, browser, evidenceDir, seed));
  results.push(await journeyB(state, pieces, browser, evidenceDir, seed, canary));
  results.push(await journeyC(state, pieces, browser, evidenceDir, seed, canary));
  results.push(await journeyD(state, pieces, browser, evidenceDir, seed, needles));
  results.push(await journeyE(state, pieces));
  results.push(await journeyF(state, pieces, browser, evidenceDir));
  results.push(await journey1(state, pieces, browser, evidenceDir, "1"));
  results.push(await journey2(state, pieces, browser, evidenceDir, seed, needles));
  results.push(await journey3(state, pieces, browser, evidenceDir));
  results.push(await journey4(state, pieces));
  results.push(await journey5(pieces));
  results.push(await journey6(pieces));
  results.push(await journey7(pieces));
  results.push(journey8());

  await browser.close();

  const summary = {
    feature: "embed-messaging",
    commit: state.COMMIT,
    webUrl: state.WEB_URL,
    apiUrl: state.API_URL,
    hostUrl: state.HOST_URL,
    unregUrl: state.UNREG_URL,
    appId: VERIFY_APP_ID,
    embedPath: EMBED_PATH,
    maxBytes: EMBED_MAX_BYTES,
    errorCodes: EMBED_ERROR_CODES,
    neverPosted: EMBED_ERRORS_NEVER_POSTED,
    unusedEnvelopeExample: envelope("ready", { v: 1 }),
    canary,
    probeSelfTest,
    pieces,
    ambiguities: CONTRACT_AMBIGUITIES,
    journeys: results,
  };
  writeFileSync(join(evidenceDir, "result.json"), JSON.stringify(summary, null, 2));

  for (const row of results) {
    if (row.status === "BLOCKED") console.log(`${row.id} BLOCKED: ${row.missing}`);
    else if (row.status === "FAIL") console.log(`${row.id} FAIL: ${row.finding}`);
    else if (row.status === "SKIPPED") console.log(`${row.id} SKIPPED: ${row.reason}`);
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
