/**
 * Run the §8.6 benchmark in headless Chrome and print one JSON report per case.
 *
 *   node dist-bench/bench/run-chrome.js --out /tmp/gram-chrome
 *
 * Also writes the browser bundle size of `@gram/crypto` (ts-mls included) next
 * to the reports.
 */
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import puppeteer from "puppeteer-core";

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, "../..");

interface Case {
  accounts: number;
  devices: number;
  incremental: boolean;
  name: string;
}

async function main(): Promise<void> {
  const outDir = parseOut(process.argv.slice(2));
  mkdirSync(outDir, { recursive: true });
  const chrome = chromeVersion();
  const bundle = await bundleBench();
  const library = await bundleLibrary();
  writeFileSync(
    join(outDir, "bundle.json"),
    JSON.stringify(
      {
        chrome,
        benchBytes: bundle.bytes,
        libraryBytes: library.bytes,
        libraryGzipBytes: library.gzipBytes,
        libraryMinified: true,
      },
      null,
      2,
    ),
  );
  process.stdout.write(
    `bundle library ${library.bytes} bytes, gzip ${library.gzipBytes}; bench ${bundle.bytes}\n`,
  );

  const cases: Case[] = [
    { name: "smoke", accounts: 2, devices: 1, incremental: false },
    { name: "500x1", accounts: 500, devices: 1, incremental: true },
    { name: "2500x1", accounts: 500, devices: 5, incremental: false },
  ];
  const only = process.argv.find((arg) => arg.startsWith("--only="))?.slice("--only=".length);
  const selected = only
    ? cases.filter((item) => item.name === only)
    : cases.filter((item) => item.name !== "smoke");
  if (selected.length === 0) throw new Error(`no case named ${only}`);

  const server = await serve(bundle.js);
  try {
    for (const item of selected) {
      process.stdout.write(`chrome ${item.name} starting\n`);
      const browser = await puppeteer.launch({
        executablePath: chrome.executablePath,
        headless: true,
        protocolTimeout: 30 * 60 * 1000,
        args: [
          // The bench container has no Chrome sandbox. The binary path is this VM's Chrome.
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--js-flags=--max-old-space-size=8192 --expose-gc",
        ],
      });
      try {
        const report = await runCase(browser, server.origin, item, chrome.version);
        const path = join(outDir, `${item.name}.json`);
        writeFileSync(path, JSON.stringify(report, null, 2));
        const row = report as {
          commitMs?: number;
          processCommitMs?: number;
          joinMs?: number;
          leaves?: number;
        };
        process.stdout.write(
          `chrome ${item.name} leaves=${row.leaves} commitMs=${row.commitMs} processMs=${row.processCommitMs} joinMs=${row.joinMs}\n`,
        );
      } finally {
        await browser.close();
      }
    }
  } finally {
    await server.close();
  }
}

function parseOut(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--out") {
      const value = argv[i + 1];
      if (!value) throw new Error("--out needs a directory");
      return value;
    }
  }
  return "/tmp/gram-chrome";
}

function chromeVersion(): { version: string; executablePath: string } {
  const executablePath = "/usr/bin/google-chrome-stable";
  const result = spawnSync(executablePath, ["--version"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || "chrome --version failed");
  const version = result.stdout.trim().replace(/^Google Chrome /, "");
  return { version, executablePath };
}

async function bundleBench(): Promise<{ js: string; bytes: number }> {
  const entry = join(packageRoot, "dist-bench/bench/browser-scale.js");
  const result = await esbuild.build({
    absWorkingDir: packageRoot,
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    write: false,
    logLevel: "warning",
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error("esbuild produced no bench bundle");
  return { js: output.text, bytes: output.contents.byteLength };
}

async function bundleLibrary(): Promise<{ bytes: number; gzipBytes: number }> {
  const result = await esbuild.build({
    absWorkingDir: packageRoot,
    entryPoints: [join(packageRoot, "dist/index.js")],
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    minify: true,
    write: false,
    logLevel: "warning",
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error("esbuild produced no library bundle");
  return { bytes: output.contents.byteLength, gzipBytes: gzipSync(output.contents).byteLength };
}

function serve(js: string): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/scale.js")) {
      res.setHeader("content-type", "text/javascript; charset=utf-8");
      res.end(js);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<!doctype html><meta charset=utf-8><title>gram scale</title>");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no listen port");
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        close: () =>
          new Promise((done, reject) => {
            server.close((error) => (error ? reject(error) : done()));
          }),
      });
    });
  });
}

async function runCase(
  browser: Awaited<ReturnType<typeof puppeteer.launch>>,
  origin: string,
  item: Case,
  chrome: string,
): Promise<unknown> {
  const page = await browser.newPage();
  page.setDefaultTimeout(30 * 60 * 1000);
  const logs: string[] = [];
  page.on("console", (message) => {
    logs.push(message.text());
  });
  page.on("pageerror", (error) => {
    logs.push(String(error));
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.evaluate(
    (args) => {
      (window as unknown as { __GRAM_ARGS: typeof args }).__GRAM_ARGS = args;
    },
    {
      accounts: item.accounts,
      devices: item.devices,
      incremental: item.incremental,
      chrome,
    },
  );
  await page.addScriptTag({ url: `${origin}/scale.js` });
  await page.waitForFunction(
    () =>
      (window as unknown as { __GRAM_REPORT?: unknown; __GRAM_ERROR?: string }).__GRAM_REPORT !==
        undefined || (window as unknown as { __GRAM_ERROR?: string }).__GRAM_ERROR !== undefined,
    { timeout: 30 * 60 * 1000, polling: 1000 },
  );
  const outcome = await page.evaluate(() => {
    const view = window as unknown as { __GRAM_REPORT?: unknown; __GRAM_ERROR?: string };
    return { report: view.__GRAM_REPORT ?? null, error: view.__GRAM_ERROR ?? null };
  });
  await page.close();
  if (outcome.error || !outcome.report) {
    throw new Error(
      `chrome ${item.name} failed: ${outcome.error ?? "no report"}\n${logs.join("\n")}`,
    );
  }
  return outcome.report;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
