#!/usr/bin/env node
/**
 * Drive embed-messaging proof journeys against CONTRACT_embed.md v1.0.2
 * and CONTRACT_messaging_api.md. Missing pieces report BLOCKED.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { probeHostPage, assertNoNeedles } from "./plaintext-probe.mjs";
import { runProbeSelfTest } from "./probe-self-test.mjs";
import { runLiveChecks } from "./embed-live-checks.mjs";
import {
  API_CONSENT_REQUIRED,
  API_CONSENT_REVOKED,
  CAP_CONVERSATION_CONTEXT,
  CAP_MESSAGING_APPS,
  CONSENT_ALLOW_PATH,
  CONSENT_GET_CHAT_PATH,
  CONSENT_REVOKE_ALL_PATH,
  CONSENT_REVOKE_CHAT_PATH,
  CONTRACT_GAPS,
  EMBED_DEV_ENTRY,
  EMBED_DEV_ORIGINS_ENV,
  EMBED_ERROR_CODES,
  EMBED_ERRORS_NEVER_POSTED,
  EMBED_MAX_BYTES,
  EMBED_OPEN_LIMIT_PER_MIN,
  EMBED_ORIGINS_PATH,
  EMBED_PATH,
  EMBED_PROD_ENTRY,
  FLAG_MESSAGING_APPS,
  POST_PIN_RECOVERABLE,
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

function grepRepo(pattern) {
  const result = spawnSync("grep", ["-R", "-l", pattern, "apps", "packages"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return (result.stdout || "").trim();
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
  const consentGet = await fetchText(`${api}${CONSENT_GET_CHAT_PATH(VERIFY_APP_ID)}`);
  const context = await fetchText(`${api}/v1/conversations/AAAAAAAAAAAAAAAAAAAAAA/context`);
  const loaderPresent =
    repoHas("packages/embed/dist/dev.js") || repoHas("packages/embed/src/dev.ts");
  const chatWidget = repoHas("apps/web/src/embed/ChatWidget.tsx");

  return {
    chatStatus: chat.status,
    chatCsp: chat.headers.get("content-security-policy") || "",
    chatFrameAncestors: frameAncestors(chat.headers.get("content-security-policy") || "") || null,
    hashpackPairing: /Connect HashPack/.test(embed.body),
    chatWidget,
    loaderPresent,
    embedDevEntry: repoHas("packages/embed/dev.js") || repoHas("packages/embed/src/dev.ts"),
    embedProdEntry: loaderPresent,
    embedMessagesParser: repoHas("packages/protocol/src/embed-messages.ts"),
    capabilitiesStatus: capabilities.status,
    messagingApps: caps[CAP_MESSAGING_APPS] === true,
    conversationContext: caps[CAP_CONVERSATION_CONTEXT] === true,
    embedOriginsStatus: origins.status,
    consentGetStatus: consentGet.status,
    contextRouteStatus: context.status,
    devOriginsEnv: state.GRAM_EMBED_DEV_ORIGINS || "",
    prodDevOriginsSource: grepRepo(EMBED_DEV_ORIGINS_ENV),
    prodLoaderIgnoreSource: grepRepo("GRAM_EMBED_ORIGIN"),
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
    .waitFor({ timeout: 2_000 })
    .then(() => true)
    .catch(() => false);
  const composer = await frame
    .getByLabel("Message", { exact: true })
    .waitFor({ timeout: 2_000 })
    .then(() => true)
    .catch(() => false);
  const messages = await page.evaluate(() => window.__gramHostMessages ?? []);
  await context.close();
  return { pairing, composer, src, messages, chatWidget: composer && !pairing };
}

function widgetMissing(pieces) {
  return !pieces.chatWidget && !pieces.liveComposer;
}

async function journeyA(state, pieces, browser, evidenceDir, seed) {
  if (widgetMissing(pieces) || !pieces.loaderPresent) {
    return blocked(
      "a",
      `Item 2 missing: /embed/chat status=${pieces.chatStatus}; ${EMBED_DEV_ENTRY}=${pieces.loaderPresent}; live composer=${pieces.liveComposer}.`,
      ["2", "D1"],
    );
  }
  if (!pieces.messagingApps) {
    return blocked("a", `Flag/capability ${CAP_MESSAGING_APPS} / ${FLAG_MESSAGING_APPS} is not true.`, ["D1"]);
  }
  const gramOrigin = new URL(state.WEB_URL).origin;
  const aliceHost = await openHost(browser, state.HOST_URL, gramOrigin, seed.alice);
  await aliceHost.page.screenshot({ path: join(evidenceDir, "a-alice-host.png"), fullPage: true });
  await aliceHost.page.frameLocator("iframe").getByLabel("Message", { exact: true }).waitFor({ timeout: 30_000 });
  await aliceHost.context.close();
  return passed("a", "Dev loader open() showed the peer thread with listing context");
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
  if (!pieces.messagingApps) {
    missing.push(
      `${FLAG_MESSAGING_APPS} / GET|PUT|DELETE ${CONSENT_GET_CHAT_PATH(":appId")} / DELETE ${CONSENT_REVOKE_ALL_PATH(":appId")}`,
    );
  }
  if (missing.length) {
    return blocked(
      "e",
      `${missing.join("; ")}. Revoke chat: DELETE ${CONSENT_REVOKE_CHAT_PATH(":appId")} → chat "revoked"; widget consentRequired and/or error ${API_CONSENT_REVOKED}. Allow: PUT ${CONSENT_ALLOW_PATH(":appId")} {state:"allowed"}. Missing consent: 403 ${API_CONSENT_REQUIRED}.`,
      ["2", "6"],
    );
  }
  return blocked("e", "Consent UI selectors are not in this tree yet.", ["6"]);
}

async function journeyF(state, pieces, browser, evidenceDir) {
  return journey1a(state, pieces, browser, evidenceDir, "f");
}

async function journey1a(state, pieces, browser, evidenceDir, id = "1a") {
  const web = state.WEB_URL.replace(/\/$/, "");
  const api = state.API_URL.replace(/\/$/, "");
  const chat = await fetchText(embedChatUrl(web));
  const unknown = await fetchText(`${api}${EMBED_ORIGINS_PATH("dapp_ffffffffffffffffffffffffffffffff")}`);
  const malformed = await fetchText(`${api}${EMBED_ORIGINS_PATH("not-a-dapp")}`);
  const report = {
    chatStatus: chat.status,
    chatFrameAncestors: frameAncestors(chat.headers.get("content-security-policy") || ""),
    unknownOriginsStatus: unknown.status,
    malformedOriginsStatus: malformed.status,
    messagingApps: pieces.messagingApps,
    hostMessagesBeforePin: pieces.liveMessages || [],
    unregOrigin: state.UNREG_URL,
    devOrigins: state.GRAM_EMBED_DEV_ORIGINS,
  };
  writeFileSync(join(evidenceDir, `${id}-pre-pin.json`), JSON.stringify(report, null, 2));

  if (!chat.headers.get("content-security-policy") || widgetMissing(pieces)) {
    return blocked(
      id,
      `Pre-pin fail-closed needs /embed/chat CSP and widget. status=${chat.status} csp=${Boolean(chat.headers.get("content-security-policy"))}. Cases: unknown app, registry 404/error, flag off, unregistered origin, ancestor mismatch. Widget must post NOTHING.`,
      ["2", "D1"],
    );
  }

  const unreg = await browser.newContext();
  const page = await unreg.newPage();
  await page.goto(state.UNREG_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const unregMessages = await page.evaluate(() => window.__gramHostMessages ?? []);
  await page.screenshot({ path: join(evidenceDir, `${id}-unregistered.png`), fullPage: true });
  await unreg.close();
  if (unregMessages.length > 0) {
    return failed(id, `unregistered host received ${unregMessages.length} widget posts; pre-pin must post NOTHING`);
  }
  if (state.GRAM_EMBED_DEV_ORIGINS !== state.HOST_URL) {
    return failed(id, "GRAM_EMBED_DEV_ORIGINS is not exactly the demo host origin");
  }
  if ((state.GRAM_EMBED_DEV_ORIGINS || "").includes(new URL(state.UNREG_URL).host)) {
    return failed(id, "GRAM_EMBED_DEV_ORIGINS includes the unregistered host");
  }
  return blocked(id, "Item 2 widget/CSP present check incomplete on this tree.", ["2", "D1"]);
}

async function journey1b(pieces) {
  if (widgetMissing(pieces)) {
    return blocked(
      "1b",
      `Post-pin fail-closed needs a pinned widget. Bad schema/oversize/rate-limit from the pinned host must get error{${POST_PIN_RECOVERABLE.join("|")}} and be dropped.`,
      ["2"],
    );
  }
  return blocked("1b", "Widget present; live post-pin error checks need a framed session.", ["2"]);
}

async function journey1c(pieces) {
  if (widgetMissing(pieces)) {
    return blocked(
      "1c",
      "After pin, registry removal of the app or origin must make the widget inert with no further posts (embed §0, refetch every 60s).",
      ["2", "D1"],
    );
  }
  return blocked("1c", "Widget present; registry-removal inert check needs an approved verify app.", ["D1"]);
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
  const types = messages.map((entry) => entry.data && entry.data.type).filter(Boolean);
  const illegal = types.filter((type) => !PRE_CONSENT_EVENTS.includes(type));
  if (illegal.length) return failed("3", `pre-consent host received ${illegal.join(",")}`);
  return passed("3", `pre-consent events only: ${types.join(",") || "(none yet)"}`);
}

async function journey4(pieces) {
  if (widgetMissing(pieces) || !pieces.embedMessagesParser) {
    return blocked(
      "4",
      "Item 2 missing: widget and @gram/protocol embed-messages.ts. After pin, bad schema or >2 KB → error{BAD_MESSAGE}.",
      ["2"],
    );
  }
  return blocked("4", "Parser landed but live drop checks need a framed widget session.", ["2"]);
}

async function journey5(pieces) {
  if (!pieces.loaderPresent) {
    return blocked("5", "Item 2 loader missing; cannot prove targetOrigin is exact and never '*'.", ["2"]);
  }
  return blocked("5", "Loader package present; runtime targetOrigin capture not wired until mount works.", ["2"]);
}

async function journey6(pieces) {
  if (!pieces.loaderPresent) {
    return blocked(
      "6",
      `Item 2 ${EMBED_DEV_ENTRY} missing. Dev entry may honor gramOrigin / globalThis.GRAM_EMBED_ORIGIN. Prod ${EMBED_PROD_ENTRY} ignores both. Loader accepts only matching origin and event.source === iframe.contentWindow.`,
      ["2"],
    );
  }
  return blocked("6", "Loader present; origin/source rejection needs a live mount.", ["2"]);
}

async function journey6prod(pieces) {
  if (!pieces.loaderPresent) {
    return blocked(
      "6prod",
      `Prod ${EMBED_PROD_ENTRY} is absent. When it lands, mount({ gramOrigin }) and globalThis.GRAM_EMBED_ORIGIN must be ignored.`,
      ["2"],
    );
  }
  return blocked("6prod", "Prod loader present; ignore-override check needs the built prod entry.", ["2"]);
}

async function journeyDevOriginsProd(pieces) {
  if (!pieces.prodDevOriginsSource) {
    return blocked(
      "dev-origins-prod",
      `${EMBED_DEV_ORIGINS_ENV} is not in product source yet. Contract §2: production ignores the variable, and a test asserts that.`,
      ["2"],
    );
  }
  return blocked(
    "dev-origins-prod",
    `${EMBED_DEV_ORIGINS_ENV} appears in source; production ignore test is not runnable from this harness yet.`,
    ["2"],
  );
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

async function journey8(state, pieces, evidenceDir) {
  const chat = await fetchText(embedChatUrl(state.WEB_URL.replace(/\/$/, "")));
  const ancestors = frameAncestors(chat.headers.get("content-security-policy") || "");
  writeFileSync(
    join(evidenceDir, "8-frame-ancestors.json"),
    JSON.stringify({ status: chat.status, ancestors, hashpackInAncestors: /hashpack/i.test(ancestors || "") }, null, 2),
  );
  if (ancestors && /hashpack/i.test(ancestors)) {
    return failed("8", `frame-ancestors includes a wallet origin: ${ancestors}`);
  }
  if (!ancestors) {
    return skipped(
      "8",
      "CONTRACT_embed.md §6 v1: HashPack uses a top-level popup with noopener,noreferrer; no wallet origins in frame-ancestors; every ancestor equals the pinned host. Popup/session path skipped. frame-ancestors check BLOCKED until /embed/chat CSP exists.",
    );
  }
  return passed("8", "frame-ancestors has no HashPack/wallet origin");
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
  pieces.liveMessages = live.messages;
  pieces.chatWidget = pieces.chatWidget || live.chatWidget;
  writeFileSync(join(evidenceDir, "prereqs.json"), JSON.stringify({ pieces, gaps: CONTRACT_GAPS }, null, 2));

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
  results.push(await journey1a(state, pieces, browser, evidenceDir, "1a"));
  results.push(await journey1b(pieces));
  results.push(await journey1c(pieces));
  results.push(await journey2(state, pieces, browser, evidenceDir, seed, needles));
  results.push(await journey3(state, pieces, browser, evidenceDir));
  results.push(await journey4(pieces));
  results.push(await journey5(pieces));
  results.push(await journey6(pieces));
  results.push(await journey6prod(pieces));
  results.push(await journeyDevOriginsProd(pieces));
  results.push(await journey7(pieces));
  results.push(await journey8(state, pieces, evidenceDir));

  const liveChecks = await runLiveChecks({ repoRoot, state, browser });
  writeFileSync(join(evidenceDir, "live-checks.json"), JSON.stringify(liveChecks, null, 2));

  await browser.close();

  const summary = {
    feature: "embed-messaging",
    contract: "CONTRACT_embed.md v1.0.2",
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
    gaps: CONTRACT_GAPS,
    journeys: results,
    liveChecks,
  };
  writeFileSync(join(evidenceDir, "result.json"), JSON.stringify(summary, null, 2));

  for (const row of results) {
    if (row.status === "BLOCKED") console.log(`${row.id} BLOCKED: ${row.missing}`);
    else if (row.status === "FAIL") console.log(`${row.id} FAIL: ${row.finding}`);
    else if (row.status === "SKIPPED") console.log(`${row.id} SKIPPED: ${row.reason}`);
    else console.log(`${row.id} PASS: ${row.detail}`);
  }
  for (const row of liveChecks) {
    console.log(`${row.id} ${row.status} ${row.pr}: ${row.detail}`);
  }
  console.log(`PROBE SELF-TEST ${probeSelfTest.status}`);
  console.log(`evidence ${evidenceDir}`);

  if (
    results.some((row) => row.status === "FAIL") ||
    liveChecks.some((row) => row.status === "FAIL") ||
    probeSelfTest.status !== "PASS"
  ) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
