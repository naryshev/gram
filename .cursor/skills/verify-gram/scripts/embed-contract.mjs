/** Locked values from CONTRACT_embed.md and CONTRACT_messaging_api.md. No extras. */

export const EMBED_GRAM_PROD_ORIGIN = "https://app.usegram.app";
export const EMBED_PATH = "/embed/chat";
export const EMBED_VERSION = 1;
export const EMBED_ENVELOPE_GRAM = "embed";
export const EMBED_MAX_BYTES = 2048;
export const EMBED_OPEN_LIMIT_PER_MIN = 10;
export const EMBED_DAPP_ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
export const EMBED_PEER_RE = /^0\.0\.[1-9][0-9]{0,15}$/;
export const EMBED_REFERRER_POLICY = "strict-origin";
export const EMBED_SANDBOX =
  "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms";
export const EMBED_ALLOW = "clipboard-write";

export const VERIFY_APP_ID = "verify-demo";

export const HOST_TO_WIDGET = ["open", "setTheme", "close"];
export const WIDGET_TO_HOST = ["ready", "consentRequired", "state", "threadOpened", "resize", "error"];
export const PRE_CONSENT_EVENTS = ["ready", "consentRequired", "resize", "error"];

export const EMBED_ERROR_CODES = [
  "BAD_MESSAGE",
  "APP_NOT_APPROVED",
  "ORIGIN_NOT_ALLOWED",
  "CONSENT_REVOKED",
  "PEER_INVALID",
  "WALLET_UNAVAILABLE",
  "SESSION_EXPIRED",
  "RATE_LIMITED",
  "INTERNAL",
];
export const EMBED_ERRORS_NEVER_POSTED = ["ORIGIN_NOT_ALLOWED", "APP_NOT_APPROVED"];

export const EMBED_ORIGINS_PATH = (dappId) => `/v1/apps/${dappId}/embed-origins`;
export const CONSENT_GET_PATH = (appId) => `/v1/me/apps/${appId}`;
export const CONSENT_ALLOW_PATH = (appId) => `/v1/me/apps/${appId}/chat`;
export const CONSENT_REVOKE_CHAT_PATH = (appId) => `/v1/me/apps/${appId}/chat`;
export const CONSENT_REVOKE_ALL_PATH = (appId) => `/v1/me/apps/${appId}`;

export const FLAG_MESSAGING_APPS = "MESSAGING_APPS_ENABLED";
export const FLAG_APP_CONSENT = "APP_CONSENT_ENABLED";
export const FLAG_CONVERSATION_CONTEXT = "CONVERSATION_CONTEXT_ENABLED";

export const CAP_MESSAGING_APPS = "messagingApps";
export const CAP_APP_CONSENT = "appConsent";
export const CAP_CONVERSATION_CONTEXT = "conversationContext";

export const API_NOT_FOUND = { error: { code: "NOT_FOUND", message: "not found" } };
export const API_CONSENT_REQUIRED = "CONSENT_REQUIRED";

export function embedChatUrl(gramOrigin, appId = VERIFY_APP_ID) {
  const url = new URL(EMBED_PATH, gramOrigin);
  url.searchParams.set("app", appId);
  url.searchParams.set("v", String(EMBED_VERSION));
  return url.toString();
}

export function envelope(type, payload = {}) {
  return { gram: EMBED_ENVELOPE_GRAM, v: EMBED_VERSION, type, ...payload };
}

export const CONTRACT_AMBIGUITIES = [
  {
    sections: "CONTRACT_embed.md §2 vs CONTRACT_messaging_api.md §0",
    quote:
      "embed: dappId must match ^[a-z0-9][a-z0-9-]{2,62}$; messaging: AppId = existing notify DappId, \"dapp_\" + 32 lowercase hex.",
    note: "Underscore in notify/messaging AppId fails the embed dappId regex.",
  },
  {
    sections: "CONTRACT_messaging_api.md §1 Embed origins vs local verify",
    quote:
      'Each origin is exactly "https://" + lowercase ASCII punycode host + optional ":" + port ... No path, query, fragment, userinfo, wildcard, trailing slash or IP literal.',
    note: "Verify hosts are http://127.0.0.1:<port>, which this rule rejects.",
  },
  {
    sections: "CONTRACT_embed.md §0 vs §4/§5",
    quote:
      "§0 Fail closed: any validation failure makes the widget inert, it posts nothing to the host after that. §4 error is listed as recoverable. §5 includes BAD_MESSAGE.",
    note: "Unclear whether a bad host message posts error{BAD_MESSAGE} or goes inert with no post.",
  },
  {
    sections: "CONTRACT_embed.md §1 vs §2",
    quote:
      "Loader accepts only event.origin === \"https://app.usegram.app\". Origin override is allowed only in the dev and test builds. Iframe src is the Gram origin /embed/chat.",
    note: "Local verify must use the launched web origin; the contract does not name the override switch.",
  },
  {
    sections: "CONTRACT_embed.md header vs CONTRACT_messaging_api.md §6",
    quote:
      "Embed header: Consent and revoke routes belong to Backend: see CONTRACT_messaging_api.md (TBD). Messaging §6 now lists DELETE /v1/me/apps/:appId/chat.",
    note: "Embed contract still marks consent routes TBD after messaging §6 named them. Messaging status line still says draft.",
  },
  {
    sections: "CONTRACT_embed.md §2 vs #111",
    quote: "The existing /embed from #111 doesn't change. Response headers on /embed/chat only.",
    note: "Harness frames /embed/chat, not /embed.",
  },
];
