import { next } from "@vercel/functions";
import {
  DEFAULT_EMBED_ORIGINS_API,
  embedChatCsp,
  isEmbedChatPath,
  isEmbedMiddlewareHost,
  messagingAppsEnabled,
  parseDevOrigins,
  resolveEmbedFrameAncestors,
} from "./embed-chat-csp.js";

const CSP_REPORT = "https://gram-api-production.up.railway.app/v1/csp-report";
const BASE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://gram-api-production.up.railway.app; object-src 'none'; base-uri 'self'; form-action 'self'; report-uri https://gram-api-production.up.railway.app/v1/csp-report; report-to csp-endpoint";

export const config = {
  matcher: ["/embed/chat", "/embed/chat/", "/embed-chat.html", "/embed-chat.html/"],
};

export default async function middleware(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!isEmbedChatPath(url.pathname)) return next();
  const host = request.headers.get("host") ?? url.host;
  if (!isEmbedMiddlewareHost(host)) return next();

  const frameAncestors = await resolveEmbedFrameAncestors({
    url,
    enabled: messagingAppsEnabled(process.env.MESSAGING_APPS_ENABLED),
    apiBase: process.env.GRAM_EMBED_ORIGINS_API ?? DEFAULT_EMBED_ORIGINS_API,
    devOrigins: parseDevOrigins(process.env.GRAM_EMBED_DEV_ORIGINS, {
      VERCEL_ENV: process.env.VERCEL_ENV,
      NODE_ENV: process.env.NODE_ENV,
    }),
  });
  const allow = frameAncestors !== "frame-ancestors 'none'";
  const headers = new Headers({
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "Content-Security-Policy": embedChatCsp(BASE_CSP, frameAncestors),
    "Reporting-Endpoints": `csp-endpoint="${CSP_REPORT}"`,
    "Cache-Control": "no-store",
  });
  if (!allow) headers.set("X-Frame-Options", "DENY");
  return next({ headers });
}
