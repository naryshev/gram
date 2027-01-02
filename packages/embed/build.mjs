import { gzipSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { execFileSync } from "node:child_process";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
mkdirSync(dist, { recursive: true });

const shared = {
  bundle: true,
  minify: true,
  target: "es2022",
  legalComments: "none",
};

await esbuild.build({
  ...shared,
  entryPoints: [join(root, "src/index.ts")],
  outfile: join(dist, "index.js"),
  format: "esm",
  define: { __GRAM_DEV__: "false" },
});

await esbuild.build({
  ...shared,
  entryPoints: [join(root, "src/index.ts")],
  outfile: join(dist, "embed.iife.js"),
  format: "iife",
  globalName: "GramEmbed",
  define: { __GRAM_DEV__: "false" },
});

await esbuild.build({
  ...shared,
  entryPoints: [join(root, "src/dev.ts")],
  outfile: join(dist, "dev.js"),
  format: "esm",
  define: { __GRAM_DEV__: "true" },
});

execFileSync("pnpm", ["exec", "tsc", "-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });

const iife = readFileSync(join(dist, "embed.iife.js"));
const gzipped = gzipSync(iife).length;
writeFileSync(join(dist, "SIZE.txt"), `iife_bytes=${iife.length}\niife_gzip=${gzipped}\n`);
