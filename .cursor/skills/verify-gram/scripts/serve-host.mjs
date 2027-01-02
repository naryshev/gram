#!/usr/bin/env node
/**
 * Static server for the verify-only demo host. Injects the Gram web origin.
 * Bind all interfaces so localhost (::1) and 127.0.0.1 both work.
 */
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const root = process.argv[2];
const port = Number(process.argv[3]);
const gramOrigin = process.argv[4];
if (!root || !port || !gramOrigin) {
  console.error("usage: serve-host.mjs <rootDir> <port> <gramOrigin>");
  process.exit(1);
}

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function safePath(urlPath) {
  const decoded = decodeURIComponent((urlPath || "/").split("?")[0]);
  const relative = decoded === "/" ? "/index.html" : decoded;
  const resolved = normalize(join(root, relative));
  if (!resolved.startsWith(normalize(root))) return null;
  return resolved;
}

const server = createServer((req, res) => {
  const file = safePath(req.url || "/");
  if (!file || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  let body = readFileSync(file);
  if (file.endsWith("index.html")) {
    body = Buffer.from(body.toString("utf8").replaceAll("__GRAM_ORIGIN__", gramOrigin), "utf8");
  }
  res.writeHead(200, {
    "content-type": types[extname(file)] || "application/octet-stream",
    "cache-control": "no-store",
  });
  res.end(body);
});

server.listen(port, () => {
  console.log(`demo host http://127.0.0.1:${port} gram=${gramOrigin}`);
});
