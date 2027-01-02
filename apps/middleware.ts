import { next } from "@vercel/functions";
import {
  DEFAULT_EMBED_ORIGINS_API,
  embedChatCsp,
  isEmbedChatPath,
  messagingAppsEnabled,
  parseDevOrigins,
  resolveEmbedFrameAncestors,
} from "./embed-chat-csp.js";

const BASE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://gram-api-production.up.railway.app; object-src 'none'; base-uri 'self'; form-action 'self'";

export const config = {
  matcher: ["/embed/chat", "/embed/chat/", "/embed-chat.html", "/embed-chat.html/"],
};

export default async function middleware(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!isEmbedChatPath(url.pathname)) return next();

  const frameAncestors = await resolveEmbedFrameAncestors({
    url,
    enabled: messagingAppsEnabled(process.env.MESSAGING_APPS_ENABLED),
    apiBase: process.env.GRAM_EMBED_ORIGINS_API ?? DEFAULT_EMBED_ORIGINS_API,
    devOrigins: parseDevOrigins(process.env.GRAM_EMBED_DEV_ORIGINS, process.env),
  });
  const allow = frameAncestors !== "frame-ancestors 'none'";
  const headers = new Headers({
    "Content-Security-Policy": embedChatCsp(BASE_CSP, frameAncestors),
    "Cache-Control": "no-store",
    "Referrer-Policy": "strict-origin",
    "X-Content-Type-Options": "nosniff",
  });
  if (!allow) headers.set("X-Frame-Options", "DENY");
  return next({ headers });
}
