/**
 * Live checks against #126 loader/schemas and #127 framing/guard.
 * Each result names the PR it points at.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EMBED_DAPP_ID_RE,
  EMBED_MAX_BYTES,
  VERIFY_APP_ID,
  embedChatUrl,
} from "./embed-contract.mjs";

function result(id, pr, status, detail) {
  return { id, pr, status, detail };
}

async function fetchText(url) {
  try {
    const response = await fetch(url, { redirect: "manual" });
    return {
      status: response.status,
      body: await response.text(),
      headers: response.headers,
    };
  } catch (error) {
    return { status: 0, body: String(error), headers: new Headers() };
  }
}

function frameAncestors(csp) {
  return (csp || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("frame-ancestors"));
}

export async function checkDappIdRegex(repoRoot) {
  const src = join(repoRoot, "packages/protocol/src/embed-messages.ts");
  if (!existsSync(src)) {
    return result("dappId", "#126", "BLOCKED", "packages/protocol/src/embed-messages.ts missing");
  }
  const text = readFileSync(src, "utf8");
  if (!text.includes("^dapp_[0-9a-f]{32}$") && !text.includes("dapp_[0-9a-f]{32}")) {
    return result("dappId", "#126", "FAIL", "embed-messages.ts does not use ^dapp_[0-9a-f]{32}$");
  }
  const mod = await import(pathToFileURL(join(repoRoot, "packages/protocol/dist/embed-messages.js")).href);
  const ok = mod.isEmbedDappId(VERIFY_APP_ID);
  const bad = ["verify-demo", "dapp_xyz", "dapp_" + "g".repeat(32), "DAPP_" + "a".repeat(32)];
  if (!ok || bad.some((id) => mod.isEmbedDappId(id))) {
    return result("dappId", "#126", "FAIL", "isEmbedDappId does not match ^dapp_[0-9a-f]{32}$");
  }
  if (!EMBED_DAPP_ID_RE.test(VERIFY_APP_ID)) {
    return result("dappId", "#126", "FAIL", "harness VERIFY_APP_ID does not match contract regex");
  }
  return result("dappId", "#126", "PASS", `isEmbedDappId accepts ${VERIFY_APP_ID} only in registry form`);
}

export async function checkParserDrops(repoRoot) {
  const dist = join(repoRoot, "packages/protocol/dist/embed-messages.js");
  if (!existsSync(dist)) {
    return result("parser-drop", "#126", "BLOCKED", "protocol embed-messages dist missing");
  }
  const mod = await import(pathToFileURL(dist).href);
  const bad = mod.parseHostMessage({ gram: "embed", v: 1, type: "open", peer: "0.0.1", extra: true });
  const over = mod.parseHostMessage({
    gram: "embed",
    v: 1,
    type: "open",
    peer: "0.0.1",
    pad: "x".repeat(EMBED_MAX_BYTES),
  });
  const widgetBad = mod.parseWidgetEvent({ gram: "embed", v: 1, type: "ready", text: "nope" });
  if (bad !== null || over !== null || widgetBad !== null) {
    return result("parser-drop", "#126", "FAIL", "parser accepted a bad schema or >2 KB message");
  }
  return result("parser-drop", "#126", "PASS", "parseHostMessage/parseWidgetEvent drop bad schema and >2 KB");
}

export async function checkProdDevOrigins(repoRoot) {
  const src = join(repoRoot, "apps/embed-chat-csp.ts");
  if (!existsSync(src)) {
    return result("dev-origins-prod", "#127", "BLOCKED", "apps/embed-chat-csp.ts missing");
  }
  const mod = await import(pathToFileURL(src).href);
  const prod = mod.parseDevOrigins("http://127.0.0.1:5190", { NODE_ENV: "production" });
  const vercel = mod.parseDevOrigins("http://127.0.0.1:5190", { VERCEL_ENV: "production" });
  const preview = mod.parseDevOrigins("http://127.0.0.1:5190", { VERCEL_ENV: "preview" });
  const unset = mod.parseDevOrigins("http://127.0.0.1:5190", {});
  if (prod.length !== 0 || vercel.length !== 0 || unset.length !== 0) {
    return result("dev-origins-prod", "#127", "FAIL", "parseDevOrigins honored GRAM_EMBED_DEV_ORIGINS in production or unset env");
  }
  if (preview[0] !== "http://127.0.0.1:5190") {
    return result("dev-origins-prod", "#127", "FAIL", "parseDevOrigins rejected a valid preview/dev origin");
  }
  return result("dev-origins-prod", "#127", "PASS", "production parseDevOrigins returns []");
}

export async function checkCspDevOrigin(state) {
  const web = state.WEB_URL.replace(/\/$/, "");
  const host = state.HOST_URL.replace(/\/$/, "");
  const chat = await fetchText(embedChatUrl(web));
  const ancestors = frameAncestors(chat.headers.get("content-security-policy") || "");
  const xfo = chat.headers.get("x-frame-options");
  if (chat.status !== 200 || !ancestors) {
    return result("csp-dev-origin", "#127", "FAIL", `/embed/chat missing CSP frame-ancestors (status=${chat.status})`);
  }
  if (!ancestors.split(/\s+/).includes(host)) {
    return result(
      "csp-dev-origin",
      "#127",
      "FAIL",
      `v1.0.3 registry 404 with GRAM_EMBED_DEV_ORIGINS must include ${host}, got ${ancestors}`,
    );
  }
  if (String(xfo || "").toUpperCase() === "DENY") {
    return result("csp-dev-origin", "#127", "FAIL", `dev-origin /embed/chat still sent X-Frame-Options: ${xfo}`);
  }
  return result("csp-dev-origin", "#127", "PASS", `registry 404: ${ancestors}; XFO=${xfo || "unset"}`);
}

export async function checkCspNoneWithoutDev(repoRoot) {
  const src = join(repoRoot, "apps/embed-chat-csp.ts");
  if (!existsSync(src)) {
    return result("csp-none-no-dev", "#127", "BLOCKED", "apps/embed-chat-csp.ts missing");
  }
  const mod = await import(pathToFileURL(src).href);
  const url = new URL(`https://app.usegram.app/embed/chat?app=${VERIFY_APP_ID}&v=1`);
  const cases = [
    {
      name: "404",
      fetchImpl: async () => new Response("missing", { status: 404 }),
    },
    {
      name: "error",
      fetchImpl: async () => {
        throw new Error("offline");
      },
    },
    {
      name: "empty",
      fetchImpl: async () =>
        Response.json({
          dappId: VERIFY_APP_ID,
          status: "approved",
          origins: [],
          updatedAt: "2027-01-02T00:00:00Z",
        }),
    },
  ];
  for (const item of cases) {
    const got = await mod.resolveEmbedFrameAncestors({
      url,
      enabled: true,
      apiBase: "https://api.example",
      fetchImpl: item.fetchImpl,
      devOrigins: [],
    });
    if (got !== "frame-ancestors 'none'") {
      return result("csp-none-no-dev", "#127", "FAIL", `${item.name} without dev origins returned ${got}`);
    }
  }
  const withDev = await mod.resolveEmbedFrameAncestors({
    url,
    enabled: true,
    apiBase: "https://api.example",
    fetchImpl: async () => new Response("missing", { status: 404 }),
    devOrigins: ["http://127.0.0.1:5190"],
  });
  if (withDev !== "frame-ancestors http://127.0.0.1:5190") {
    return result("csp-none-no-dev", "#127", "FAIL", `404 with dev origins returned ${withDev}`);
  }
  return result("csp-none-no-dev", "#127", "PASS", "404/error/empty without dev origins yield frame-ancestors 'none'");
}

export async function checkUnregisteredFrame(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const blocked = [];
  page.on("console", (msg) => blocked.push(msg.text()));
  await page.goto(state.UNREG_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1500);
  const frames = page.frames().map((frame) => frame.url());
  const messages = await page.evaluate(() => window.__gramHostMessages ?? []);
  await context.close();
  if (messages.length > 0) {
    return result("unreg-frame", "#127", "FAIL", `unregistered host received ${messages.length} widget posts`);
  }
  const framedChat = frames.some((url) => url.includes("/embed/chat") && !url.startsWith("chrome-error"));
  if (framedChat) {
    return result("unreg-frame", "#127", "FAIL", `unregistered origin framed /embed/chat: ${frames.join(" ")}`);
  }
  return result("unreg-frame", "#127", "PASS", "unregistered origin did not keep a live /embed/chat frame; host received no posts");
}

export async function checkDemoHostFrame(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);
  const frames = page.frames().map((frame) => frame.url());
  const iframeCount = await page.locator("iframe").count();
  await context.close();
  const live = frames.some((url) => url.includes("/embed/chat") && url.includes(VERIFY_APP_ID));
  if (!live) {
    return result(
      "demo-frame",
      "#127",
      "FAIL",
      `demo host :5190 could not keep /embed/chat framed (iframes=${iframeCount}, frames=${frames.join(" | ")}). Local Vite CSP or registry fail-closed blocked the dev origin.`,
    );
  }
  return result("demo-frame", "#127", "PASS", "demo host framed /embed/chat");
}

async function withHostPage(browser, hostUrl, fn) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(500);
  try {
    return await fn(page);
  } finally {
    await context.close();
  }
}

export async function checkDevLoader(browser, state) {
  return withHostPage(browser, state.HOST_URL, async (page) => {
    const mounted = await page.evaluate(() => {
      const iframe = document.querySelector("iframe");
      return {
        hasMount: Boolean(window.GramEmbedDev && typeof window.GramEmbedDev.mount === "function"),
        src: iframe ? iframe.src : null,
        gramOrigin: globalThis.GRAM_EMBED_ORIGIN || null,
      };
    });
    if (!mounted.hasMount) {
      return result("dev-loader", "#126", "FAIL", "demo host did not load @gram/embed/dev mount()");
    }
    const expected = `${state.WEB_URL.replace(/\/$/, "")}/embed/chat?app=${VERIFY_APP_ID}&v=1`;
    if (mounted.src !== expected) {
      return result("dev-loader", "#126", "FAIL", `dev loader iframe src ${mounted.src} != ${expected}`);
    }
    if (mounted.gramOrigin !== state.WEB_URL.replace(/\/$/, "")) {
      return result("dev-loader", "#126", "FAIL", "demo host did not set GRAM_EMBED_ORIGIN to the launched web origin");
    }
    return result("dev-loader", "#126", "PASS", `dev loader used gramOrigin ${mounted.gramOrigin}`);
  });
}

export async function checkProdLoaderIgnoresOverride(browser, state) {
  return withHostPage(browser, state.HOST_URL, async (page) => {
    const src = await page.evaluate(async (app) => {
      const mod = await import("/gram-embed-prod.js");
      if (window.__gramEmbed && typeof window.__gramEmbed.destroy === "function") {
        window.__gramEmbed.destroy();
      }
      globalThis.GRAM_EMBED_ORIGIN = "http://127.0.0.1:5180";
      const root = document.createElement("div");
      document.body.appendChild(root);
      const embed = mod.mount(root, { app, gramOrigin: "http://127.0.0.1:5180" });
      const iframe = root.querySelector("iframe");
      const value = iframe ? iframe.src : null;
      embed.destroy();
      return value;
    }, VERIFY_APP_ID);
    if (!src) return result("prod-loader", "#126", "FAIL", "prod mount did not create an iframe");
    if (!src.startsWith("https://app.usegram.app/embed/chat?")) {
      return result("prod-loader", "#126", "FAIL", `prod @gram/embed honored override, src=${src}`);
    }
    return result("prod-loader", "#126", "PASS", "prod entry ignored gramOrigin and GRAM_EMBED_ORIGIN");
  });
}

export async function checkLoaderOriginSource(browser, state) {
  return withHostPage(browser, state.HOST_URL, async (page) => {
    const seen = await page.evaluate(async (app) => {
      if (window.__gramEmbed && typeof window.__gramEmbed.destroy === "function") {
        window.__gramEmbed.destroy();
      }
      const mod = await import("/gram-embed-dev.js");
      const root = document.createElement("div");
      document.body.appendChild(root);
      const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
      const embed = mod.mount(root, { app, gramOrigin });
      const iframe = root.querySelector("iframe");
      const hits = [];
      embed.on("ready", () => hits.push("ready"));
      const fire = (origin, source) => {
        const event = new MessageEvent("message", {
          data: { gram: "embed", v: 1, type: "ready" },
          origin,
        });
        Object.defineProperty(event, "source", { value: source });
        window.dispatchEvent(event);
      };
      fire("https://evil.example", iframe.contentWindow);
      fire(gramOrigin, window);
      fire("https://app.usegram.app.evil.test", iframe.contentWindow);
      const afterReject = hits.slice();
      fire(gramOrigin, iframe.contentWindow);
      embed.destroy();
      return { afterReject, afterAccept: hits };
    }, VERIFY_APP_ID);
    if (seen.afterReject.length !== 0) {
      return result("loader-origin-source", "#126", "FAIL", `loader accepted a foreign origin or non-iframe source: ${seen.afterReject}`);
    }
    if (!seen.afterAccept.includes("ready")) {
      return result("loader-origin-source", "#126", "FAIL", "loader dropped a valid iframe ready event");
    }
    return result("loader-origin-source", "#126", "PASS", "loader rejected non-Gram origin, prefix origin, and non-iframe source");
  });
}

export async function checkTargetOrigin(browser, state) {
  return withHostPage(browser, state.HOST_URL, async (page) => {
    const posted = await page.evaluate(async (app) => {
      if (window.__gramEmbed && typeof window.__gramEmbed.destroy === "function") {
        window.__gramEmbed.destroy();
      }
      const mod = await import("/gram-embed-dev.js");
      const root = document.createElement("div");
      document.body.appendChild(root);
      const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
      const embed = mod.mount(root, { app, gramOrigin, theme: "light" });
      const iframe = root.querySelector("iframe");
      const calls = [];
      const fake = {
        postMessage(data, targetOrigin) {
          calls.push({ data, targetOrigin });
        },
      };
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fake });
      iframe.dispatchEvent(new Event("load"));
      const ready = new MessageEvent("message", {
        data: { gram: "embed", v: 1, type: "ready" },
        origin: gramOrigin,
      });
      Object.defineProperty(ready, "source", { value: fake });
      window.dispatchEvent(ready);
      embed.open({ peer: "0.0.910002" });
      embed.destroy();
      return calls;
    }, VERIFY_APP_ID);
    if (posted.length === 0) {
      return result("targetOrigin", "#126", "FAIL", "loader posted nothing after ready");
    }
    const bad = posted.filter((call) => call.targetOrigin !== state.WEB_URL.replace(/\/$/, ""));
    if (bad.length) {
      return result("targetOrigin", "#126", "FAIL", `targetOrigin was not exact: ${JSON.stringify(bad)}`);
    }
    if (posted.some((call) => call.targetOrigin === "*" || String(call.targetOrigin).endsWith("*"))) {
      return result("targetOrigin", "#126", "FAIL", "loader posted with *");
    }
    return result("targetOrigin", "#126", "PASS", `all posts used exact targetOrigin ${state.WEB_URL}`);
  });
}

async function waitForReady(page, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const ready = await page.evaluate(() =>
      (window.__gramHostMessages || []).some((row) => row.data && row.data.type === "ready"),
    );
    if (ready) return true;
    await page.waitForTimeout(200);
  }
  return false;
}

export async function checkHandshakeReady(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const started = Date.now();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  const auto = await waitForReady(page, 5000);
  const elapsed = Date.now() - started;
  await context.close();
  if (!auto) {
    return result("handshake-ready", "#127", "FAIL", `widget did not post ready within 5s of opening :5190`);
  }
  return result("handshake-ready", "#127", "PASS", `widget posted ready in ${elapsed}ms`);
}

export async function checkLoaderSilentUntilReady(browser, state) {
  return withHostPage(browser, state.HOST_URL, async (page) => {
    const posted = await page.evaluate(async (app) => {
      if (window.__gramEmbed && typeof window.__gramEmbed.destroy === "function") {
        window.__gramEmbed.destroy();
      }
      const mod = await import("/gram-embed-dev.js");
      const root = document.createElement("div");
      document.body.appendChild(root);
      const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
      const embed = mod.mount(root, { app, gramOrigin, theme: "dark" });
      const iframe = root.querySelector("iframe");
      const calls = [];
      const fake = {
        postMessage(data, targetOrigin) {
          calls.push({ data, targetOrigin });
        },
      };
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fake });
      iframe.dispatchEvent(new Event("load"));
      embed.setTheme("light");
      embed.open({ peer: "0.0.910002" });
      const beforeReady = calls.slice();
      const ready = new MessageEvent("message", {
        data: { gram: "embed", v: 1, type: "ready" },
        origin: gramOrigin,
      });
      Object.defineProperty(ready, "source", { value: fake });
      window.dispatchEvent(ready);
      const afterReady = calls.slice();
      embed.destroy();
      return { beforeReady, afterReady };
    }, VERIFY_APP_ID);
    if (posted.beforeReady.length !== 0) {
      return result("loader-silent-load", "#126", "FAIL", `loader posted before ready: ${JSON.stringify(posted.beforeReady)}`);
    }
    const types = posted.afterReady.map((call) => call.data && call.data.type);
    if (!types.includes("setTheme") || !types.includes("open")) {
      return result("loader-silent-load", "#126", "FAIL", `queued setTheme/open not flushed after ready: ${JSON.stringify(types)}`);
    }
    return result("loader-silent-load", "#126", "PASS", "loader posted nothing on load and flushed queued setTheme/open after ready");
  });
}

export async function checkQueuedAppliedAfterReady(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  if (!(await waitForReady(page, 5000))) {
    await context.close();
    return result("queued-after-ready", "#127", "FAIL", "ready never arrived, so queued setTheme/open could not apply");
  }
  await page.waitForTimeout(500);
  const chat = page.frames().find((frame) => frame.url().includes("/embed/chat"));
  if (!chat) {
    await context.close();
    return result("queued-after-ready", "#127", "FAIL", "framed /embed/chat missing after ready");
  }
  const applied = await chat.evaluate(() => ({
    theme: document.documentElement.dataset.theme || null,
    context: document.getElementById("embed-context")?.textContent || null,
    ready: document.documentElement.dataset.ready || null,
  }));
  await context.close();
  if (applied.theme !== "light") {
    return result("queued-after-ready", "#127", "FAIL", `queued setTheme not applied after ready: ${JSON.stringify(applied)}`);
  }
  if (!applied.context || !applied.context.includes("Oak desk lamp")) {
    return result("queued-after-ready", "#127", "FAIL", `queued open context not applied after ready: ${JSON.stringify(applied)}`);
  }
  return result("queued-after-ready", "#127", "PASS", "queued setTheme and open applied after ready");
}

async function holdRegistry(page) {
  let release = () => undefined;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/v1/apps/**/embed-origins", async (route) => {
    await held;
    await route.continue();
  });
  return () => release();
}

export async function checkPrePinBuffer(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const release = await holdRegistry(page);
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(800);
  const framed = page.frames().some((frame) => frame.url().includes("/embed/chat"));
  if (!framed) {
    release();
    await context.close();
    return result("pre-pin-buffer", "#127", "FAIL", "iframe did not frame while registry fetch was held");
  }
  await page.evaluate(() => {
    if (window.__gramEmbed && typeof window.__gramEmbed.destroy === "function") {
      window.__gramEmbed.destroy();
    }
    const cfg = window.__GRAM_VERIFY_HOST__;
    const iframe = document.createElement("iframe");
    iframe.src = `${cfg.gramOrigin}/embed/chat?app=${cfg.appId}&v=1`;
    document.getElementById("gram-embed-root").replaceChildren(iframe);
  });
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const iframe = document.querySelector("iframe");
    const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
    for (let i = 1; i <= 9; i++) {
      iframe.contentWindow.postMessage(
        {
          gram: "embed",
          v: 1,
          type: "open",
          peer: "0.0.910002",
          context: { kind: "listing", id: `buf-${i}`, title: `BUF${i}` },
        },
        gramOrigin,
      );
    }
  });
  release();
  if (!(await waitForReady(page, 5000))) {
    await context.close();
    return result("pre-pin-buffer", "#127", "FAIL", "widget never posted ready after the held registry fetch");
  }
  await page.waitForTimeout(400);
  const chat = page.frames().find((frame) => frame.url().includes("/embed/chat"));
  const beforeOpen = chat
    ? await chat.evaluate(() => document.getElementById("embed-context")?.textContent || "")
    : "";
  if (beforeOpen) {
    await context.close();
    return result("pre-pin-buffer", "#127", "FAIL", `pre-ready host messages were replayed: ${beforeOpen}`);
  }
  await page.evaluate(() => {
    const iframe = document.querySelector("iframe");
    const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
    iframe.contentWindow.postMessage(
      {
        gram: "embed",
        v: 1,
        type: "open",
        peer: "0.0.910002",
        context: { kind: "listing", id: "after-ready", title: "AFTERREADY" },
      },
      gramOrigin,
    );
  });
  await page.waitForTimeout(400);
  const afterOpen = chat
    ? await chat.evaluate(() => ({
        label: document.getElementById("embed-context")?.textContent || "",
        ready: document.documentElement.dataset.ready || null,
      }))
    : { label: "", ready: null };
  await context.close();
  if (!afterOpen.label.includes("AFTERREADY")) {
    return result(
      "pre-pin-buffer",
      "#127",
      "FAIL",
      `widget was not live after discarding pre-ready messages: ${JSON.stringify(afterOpen)}`,
    );
  }
  return result(
    "pre-pin-buffer",
    "#127",
    "PASS",
    "pre-ready parent messages discarded; ready posted; post-ready open applied",
  );
}

export async function checkNonParentSilent(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const release = await holdRegistry(page);
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(800);
  const chat = page.frames().find((frame) => frame.url().includes("/embed/chat"));
  if (!chat) {
    release();
    await context.close();
    return result("non-parent-silent", "#127", "FAIL", "iframe did not frame while registry fetch was held");
  }
  await chat.evaluate(() => {
    const stray = new MessageEvent("message", {
      data: { gram: "embed", v: 1, type: "setTheme", theme: "dark" },
      origin: "http://127.0.0.1:5190",
    });
    Object.defineProperty(stray, "source", { value: {} });
    window.dispatchEvent(stray);
  });
  release();
  const ready = await waitForReady(page, 5000);
  const messages = await page.evaluate(() => window.__gramHostMessages || []);
  await context.close();
  if (!ready) {
    return result("non-parent-silent", "#127", "FAIL", "non-parent message before pin prevented ready");
  }
  if (messages.some((row) => row.data && row.data.type === "error")) {
    return result("non-parent-silent", "#127", "FAIL", `non-parent message produced a host error: ${JSON.stringify(messages)}`);
  }
  return result("non-parent-silent", "#127", "PASS", "non-parent message before pin was dropped; widget still posted ready");
}

export async function checkPostPinBadMessage(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  if (!(await waitForReady(page, 5000))) {
    await context.close();
    return result("post-pin-bad", "#127", "BLOCKED", "widget never posted ready, so post-pin BAD_MESSAGE is not drivable");
  }
  const seen = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe");
    const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
    const before = (window.__gramHostMessages || []).length;
    iframe.contentWindow.postMessage({ gram: "embed", v: 1, type: "nope" }, gramOrigin);
    iframe.contentWindow.postMessage(
      { gram: "embed", v: 1, type: "open", peer: "0.0.1", pad: "x".repeat(2100) },
      gramOrigin,
    );
    await new Promise((resolve) => setTimeout(resolve, 800));
    return (window.__gramHostMessages || []).slice(before).map((row) => row.data);
  });
  await context.close();
  const codes = seen.filter((data) => data && data.type === "error").map((data) => data.code);
  if (!codes.includes("BAD_MESSAGE")) {
    return result("post-pin-bad", "#127", "FAIL", `pinned host bad/oversize messages produced ${JSON.stringify(seen)}`);
  }
  return result("post-pin-bad", "#127", "PASS", "pinned host bad schema and >2 KB got error{BAD_MESSAGE}");
}

export async function checkPostPinPeerAndRate(browser, state) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(state.HOST_URL, { waitUntil: "domcontentloaded" });
  if (!(await waitForReady(page, 5000))) {
    await context.close();
    return result("post-pin-rate", "#127", "BLOCKED", "widget never posted ready");
  }
  const outcome = await page.evaluate(async () => {
    const iframe = document.querySelector("iframe");
    const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
    const before = (window.__gramHostMessages || []).length;
    for (let i = 0; i < 11; i++) {
      iframe.contentWindow.postMessage({ gram: "embed", v: 1, type: "open", peer: "0.0.910002" }, gramOrigin);
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
    const widget = (window.__gramHostMessages || []).slice(before).map((row) => row.data);
    let peerInvalid = null;
    if (window.__gramEmbed && typeof window.__gramEmbed.open === "function") {
      const codes = [];
      const off = window.__gramEmbed.on("error", (event) => codes.push(event.code));
      window.__gramEmbed.open({ peer: "not-a-peer" });
      off();
      peerInvalid = codes;
    }
    return { widget, peerInvalid };
  });
  await context.close();
  const rate = (outcome.widget || []).some((data) => data && data.type === "error" && data.code === "RATE_LIMITED");
  const peer = Array.isArray(outcome.peerInvalid) && outcome.peerInvalid.includes("PEER_INVALID");
  if (!rate || !peer) {
    return result(
      "post-pin-rate",
      "#127",
      "FAIL",
      `RATE_LIMITED=${rate} PEER_INVALID=${peer} widget=${JSON.stringify(outcome.widget)} loader=${JSON.stringify(outcome.peerInvalid)}`,
    );
  }
  return result("post-pin-rate", "#127", "PASS", "widget 11th open RATE_LIMITED; loader bad peer PEER_INVALID");
}

export async function checkRegistryRemoval(browser, state) {
  return result(
    "registry-removal",
    "#127",
    "BLOCKED",
    "registry route is absent and cannot be flipped after pin; widget refetch is 60s. Guard unit test covers refreshOrigins drop.",
  );
}

export async function checkOpenRateLimit(browser, state) {
  return withHostPage(browser, state.HOST_URL, async (page) => {
    const codes = await page.evaluate(async (app) => {
      if (window.__gramEmbed && typeof window.__gramEmbed.destroy === "function") {
        window.__gramEmbed.destroy();
      }
      const mod = await import("/gram-embed-dev.js");
      const root = document.createElement("div");
      document.body.appendChild(root);
      const gramOrigin = window.__GRAM_VERIFY_HOST__.gramOrigin;
      const embed = mod.mount(root, { app, gramOrigin });
      const iframe = root.querySelector("iframe");
      const fake = { postMessage() {} };
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fake });
      const ready = new MessageEvent("message", {
        data: { gram: "embed", v: 1, type: "ready" },
        origin: gramOrigin,
      });
      Object.defineProperty(ready, "source", { value: fake });
      window.dispatchEvent(ready);
      const seen = [];
      embed.on("error", (event) => seen.push(event.code));
      for (let i = 0; i < 11; i++) embed.open({ peer: "0.0.910002" });
      embed.destroy();
      return seen;
    }, VERIFY_APP_ID);
    if (codes.length !== 1 || codes[0] !== "RATE_LIMITED") {
      return result("open-rate", "#126", "FAIL", `11th open produced ${JSON.stringify(codes)}, expected [RATE_LIMITED]`);
    }
    return result("open-rate", "#126", "PASS", "11th open emitted RATE_LIMITED");
  });
}

export async function runLiveChecks({ repoRoot, state, browser }) {
  const checks = [];
  checks.push(await checkDappIdRegex(repoRoot));
  checks.push(await checkParserDrops(repoRoot));
  checks.push(await checkProdDevOrigins(repoRoot));
  checks.push(await checkCspDevOrigin(state));
  checks.push(await checkCspNoneWithoutDev(repoRoot));
  checks.push(await checkUnregisteredFrame(browser, state));
  checks.push(await checkDemoHostFrame(browser, state));
  checks.push(await checkHandshakeReady(browser, state));
  checks.push(await checkQueuedAppliedAfterReady(browser, state));
  checks.push(await checkPrePinBuffer(browser, state));
  checks.push(await checkNonParentSilent(browser, state));
  checks.push(await checkPostPinBadMessage(browser, state));
  checks.push(await checkPostPinPeerAndRate(browser, state));
  checks.push(await checkRegistryRemoval(browser, state));
  if (existsSync(join(repoRoot, "packages/embed/dist/dev.js"))) {
    checks.push(await checkDevLoader(browser, state));
    checks.push(await checkProdLoaderIgnoresOverride(browser, state));
    checks.push(await checkLoaderOriginSource(browser, state));
    checks.push(await checkTargetOrigin(browser, state));
    checks.push(await checkOpenRateLimit(browser, state));
    checks.push(await checkLoaderSilentUntilReady(browser, state));
  } else {
    for (const id of ["dev-loader", "prod-loader", "loader-origin-source", "targetOrigin", "open-rate", "loader-silent-load"]) {
      checks.push(result(id, "#126", "BLOCKED", "packages/embed/dist not built"));
    }
  }
  return checks;
}
