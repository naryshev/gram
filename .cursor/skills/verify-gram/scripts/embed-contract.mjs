/** Locked values from CONTRACT_embed.md v1.0.2 and CONTRACT_messaging_api.md. */

export const EMBED_GRAM_PROD_ORIGIN = "https://app.usegram.app";
export const EMBED_PATH = "/embed/chat";
export const EMBED_VERSION = 1;
export const EMBED_ENVELOPE_GRAM = "embed";
export const EMBED_MAX_BYTES = 2048;
export const EMBED_OPEN_LIMIT_PER_MIN = 10;
export const EMBED_DAPP_ID_RE = /^dapp_[0-9a-f]{32}$/;
export const EMBED_PEER_RE = /^0\.0\.[1-9][0-9]{0,15}$/;
export const EMBED_REFERRER_POLICY = "strict-origin";
export const EMBED_SANDBOX =
  "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms";
export const EMBED_ALLOW = "clipboard-write";
export const EMBED_DEV_ORIGINS_ENV = "GRAM_EMBED_DEV_ORIGINS";
export const EMBED_DEV_ORIGIN_GLOBAL = "GRAM_EMBED_ORIGIN";
export const EMBED_DEV_ENTRY = "@gram/embed/dev";
export const EMBED_PROD_ENTRY = "@gram/embed";

/** Verify fixture app id. Matches ^dapp_[0-9a-f]{32}$. */
export const VERIFY_APP_ID = "dapp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

export const HOST_TO_WIDGET = ["open", "setTheme", "close"];
export const WIDGET_TO_HOST = ["ready", "consentRequired", "state", "threadOpened", "resize", "error"];
export const PRE_CONSENT_EVENTS = ["ready", "consentRequired", "resize", "error"];
export const POST_PIN_RECOVERABLE = ["BAD_MESSAGE", "PEER_INVALID", "RATE_LIMITED"];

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
export const CONSENT_GET_CHAT_PATH = (appId) => `/v1/me/apps/${appId}/chat`;
export const CONSENT_ALLOW_PATH = (appId) => `/v1/me/apps/${appId}/chat`;
export const CONSENT_REVOKE_CHAT_PATH = (appId) => `/v1/me/apps/${appId}/chat`;
export const CONSENT_REVOKE_ALL_PATH = (appId) => `/v1/me/apps/${appId}`;

export const FLAG_MESSAGING_APPS = "MESSAGING_APPS_ENABLED";
export const FLAG_CONVERSATION_CONTEXT = "CONVERSATION_CONTEXT_ENABLED";

export const CAP_MESSAGING_APPS = "messagingApps";
export const CAP_APP_CONSENT = "appConsent";
export const CAP_CONVERSATION_CONTEXT = "conversationContext";

export const API_NOT_FOUND = { error: { code: "NOT_FOUND", message: "not found" } };
export const API_CONSENT_REQUIRED = "CONSENT_REQUIRED";
export const API_CONSENT_REVOKED = "CONSENT_REVOKED";

export function embedChatUrl(gramOrigin, appId = VERIFY_APP_ID) {
  const url = new URL(EMBED_PATH, gramOrigin);
  url.searchParams.set("app", appId);
  url.searchParams.set("v", String(EMBED_VERSION));
  return url.toString();
}

export function envelope(type, payload = {}) {
  return { gram: EMBED_ENVELOPE_GRAM, v: EMBED_VERSION, type, ...payload };
}

export function isDevHostOrigin(origin) {
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin);
}

export const CONTRACT_GAPS = [
  {
    sections: "CONTRACT_messaging_api.md §6 / §6.1 vs CONTRACT_embed.md header",
    quote:
      "Embed v1.0.2: The flag is MESSAGING_APPS_ENABLED. Messaging §6.1 still says Flag: APP_CONSENT_ENABLED. §6 still says when APP_CONSENT_ENABLED is on.",
    note: "Harness follows embed v1.0.2 and the user instruction: consent uses MESSAGING_APPS_ENABLED.",
  },
  {
    sections: "CONTRACT_messaging_api.md §7 vs CONTRACT_embed.md header",
    quote:
      "Embed header lists errors 403 CONSENT_REQUIRED and CONSENT_REVOKED. Messaging §7 lists 403 CONSENT_REQUIRED only.",
    note: "CONSENT_REVOKED is an embed widget error code (§5). It is not in the messaging HTTP error table.",
  },
  {
    sections: "CONTRACT_messaging_api.md §0",
    quote: "CONTRACT_embed.md v1.0.1 (Chain) already uses it.",
    note: "Messaging §0 still cites embed v1.0.1; the locked file is v1.0.2.",
  },
  {
    sections: "CONTRACT_embed.md §2 GRAM_EMBED_DEV_ORIGINS",
    quote:
      "Production ignores the variable, and a test asserts that.",
    note: "No production ignore test exists on main yet. Harness records this as BLOCKED until item 2 lands that test.",
  },
  {
    sections: "CONTRACT_embed.md §1 loader URL",
    quote: "There's no dependency, and it's ESM plus one IIFE build.",
    note: "The contract does not name the script URL the host loads. Demo host sets GRAM_EMBED_ORIGIN and mounts if @gram/embed/dev is present.",
  },
];
