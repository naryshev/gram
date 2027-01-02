import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const embedHtml = join(webRoot, "dist", "embed.html");
const indexHtml = join(webRoot, "dist", "index.html");

if (!existsSync(embedHtml)) {
  console.error("dist/embed.html is missing. /embed would otherwise serve the full app.");
  process.exit(1);
}
const html = readFileSync(embedHtml, "utf8");
if (!html.includes("Connect a wallet") && !html.includes("/assets/embed-")) {
  console.error("dist/embed.html is not the connect-only embed document.");
  process.exit(1);
}
if (html.includes("/assets/main-") || html.includes("boot-app")) {
  console.error("dist/embed.html references the signed-in app bundle.");
  process.exit(1);
}
if (!existsSync(indexHtml)) {
  console.error("dist/index.html is missing.");
  process.exit(1);
}
