#!/usr/bin/env node
/**
 * Drive the mapped Send DM feature against a launched verify instance.
 * Uses the DEV-only wallet fixture; never HashPack or mainnet.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const runRoot = process.env.GRAM_VERIFY_ROOT ?? "/tmp/gram-verify";
const { chromium } = require(join(runRoot, "playwright/node_modules/playwright-core"));
const statePath = join(runRoot, "state.env");
const seedPath = join(runRoot, "seed.json");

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

async function waitForActiveDevices(databaseUrl, accounts) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = spawnSync(
      "psql",
      [databaseUrl, "-tAc", `SELECT count(*) FROM devices WHERE status = 'active' AND account IN ('${accounts.join("','")}')`],
      { encoding: "utf8" },
    );
    if (result.status === 0 && Number(result.stdout.trim()) >= accounts.length) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`timed out waiting for active devices for ${accounts.join(", ")}`);
}

async function signedInPage(browser, webUrl, wallet) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript((seed) => {
    sessionStorage.setItem("gram-verify-wallet", JSON.stringify(seed));
  }, { accountId: wallet.accountId, secretKeyHex: wallet.secretKeyHex });
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  await page.goto(webUrl, { waitUntil: "domcontentloaded" });
  const splash = page.getByRole("button", { name: "Tap to enter Gram" });
  if (await splash.isVisible().catch(() => false)) {
    await splash.click();
  }
  await page.getByTestId("header-auth-status").waitFor();
  await page.getByLabel(new RegExp(`Signed in as .*${wallet.accountId.replaceAll(".", "\\.")}`)).waitFor();
  return { context, page };
}

async function main() {
  const state = loadState();
  const seed = JSON.parse(readFileSync(seedPath, "utf8"));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const evidenceDir = join(state.EVIDENCE_ROOT, stamp);
  mkdirSync(evidenceDir, { recursive: true });
  const message = `verify-dm-${Date.now()}`;

  const browser = await chromium.launch({
    executablePath: process.env.GRAM_VERIFY_CHROME ?? "/usr/bin/google-chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const alice = await signedInPage(browser, state.WEB_URL, seed.alice);
  const bob = await signedInPage(browser, state.WEB_URL, seed.bob);
  await alice.page.screenshot({ path: join(evidenceDir, "01-alice-signed-in.png"), fullPage: true });
  await bob.page.screenshot({ path: join(evidenceDir, "02-bob-signed-in.png"), fullPage: true });

  await waitForActiveDevices(state.DATABASE_URL, [seed.alice.accountId, seed.bob.accountId]);

  await alice.page.goto(`${state.WEB_URL}/chats/${seed.bob.accountId}`, { waitUntil: "domcontentloaded" });
  const composer = alice.page.getByLabel("Message", { exact: true });
  await composer.waitFor();
  const pendingBanner = alice.page.getByTestId("pending-dm-banner");
  if (await pendingBanner.isVisible().catch(() => false)) {
    await pendingBanner.waitFor({ state: "hidden", timeout: 30_000 });
  }
  await alice.page.screenshot({ path: join(evidenceDir, "03-alice-dm-open.png"), fullPage: true });
  await composer.fill(message);
  await alice.page.getByLabel("Send message", { exact: true }).click();
  await alice.page.getByText(message, { exact: true }).first().waitFor();
  await alice.page.screenshot({ path: join(evidenceDir, "04-alice-sent.png"), fullPage: true });

  await bob.page.goto(`${state.WEB_URL}/chats/${seed.alice.accountId}`, { waitUntil: "domcontentloaded" });
  await bob.page.getByText(message, { exact: true }).first().waitFor();
  await bob.page.screenshot({ path: join(evidenceDir, "05-bob-received.png"), fullPage: true });

  const db = spawnSync(
    "psql",
    [
      state.DATABASE_URL,
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      `SELECT account, device_id, status FROM devices ORDER BY account;`,
      "-c",
      `SELECT id, kind, dm_pair_key FROM conversations WHERE kind = 'dm' ORDER BY created_at;`,
      "-c",
      `SELECT topic_id, sequence, octet_length(payload) AS payload_bytes FROM hcs_cache ORDER BY topic_id, sequence;`,
    ],
    { encoding: "utf8" },
  );
  writeFileSync(join(evidenceDir, "06-db.txt"), `${db.stdout}\n${db.stderr}`);
  if (db.status !== 0) {
    throw new Error(`database evidence query failed: ${db.stderr}`);
  }
  if (!/0\.0\.910001/.test(db.stdout) || !/0\.0\.910002/.test(db.stdout)) {
    throw new Error("expected both synthetic accounts to have device rows");
  }
  if (!/dm/.test(db.stdout)) {
    throw new Error("expected a dm conversation row after send");
  }

  const conv = spawnSync(
    "psql",
    [state.DATABASE_URL, "-tAc", "SELECT id FROM conversations WHERE kind = 'dm' ORDER BY created_at DESC LIMIT 1"],
    { encoding: "utf8" },
  );
  writeFileSync(
    join(evidenceDir, "result.json"),
    JSON.stringify(
      {
        feature: "send-dm",
        message,
        alice: seed.alice.accountId,
        bob: seed.bob.accountId,
        conversationId: conv.stdout.trim(),
        webUrl: state.WEB_URL,
        apiUrl: state.API_URL,
        commit: state.COMMIT,
      },
      null,
      2,
    ),
  );

  await alice.context.close();
  await bob.context.close();
  await browser.close();
  console.log(`SEND DM OK: ${message}`);
  console.log(`evidence ${evidenceDir}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
