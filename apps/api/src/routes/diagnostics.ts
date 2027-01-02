import { createHmac, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { HttpError } from "../errors.js";
import { RateLimiter } from "../rate-limit.js";

export const DIAGNOSTICS_SUNSET = "2027-01-31T00:00:00Z";
const DIAGNOSTICS_SUNSET_MS = Date.parse(DIAGNOSTICS_SUNSET);

const BODY_LIMIT = 16 * 1024;
const FIELD_LIMIT = 512;
const MAX_REPORTS = 20;
const GLOBAL_LOG_LIMIT = 120;

const CSP_KEYWORDS = new Set([
  "inline",
  "eval",
  "self",
  "'self'",
  "wasm-eval",
  "trusted-types-policy",
  "trusted-types-sink",
  "about:blank",
  "about:srcdoc",
]);

type RecordValue = Record<string, unknown>;

// Shared by both diagnostic endpoints and every server instance in this process.
let logTokens = GLOBAL_LOG_LIMIT;
let lastRefill = Date.now();

function takeLogToken(): boolean {
  const now = Date.now();
  if (now > lastRefill) {
    logTokens = Math.min(
      GLOBAL_LOG_LIMIT,
      logTokens + ((now - lastRefill) * GLOBAL_LOG_LIMIT) / 60_000,
    );
  }
  lastRefill = now;
  if (logTokens < 1) return false;
  logTokens -= 1;
  return true;
}

export function resetDiagnosticsLogLimitForTests(): void {
  logTokens = GLOBAL_LOG_LIMIT;
  lastRefill = Date.now();
}

export function diagnosticsExpired(): boolean {
  return Date.now() >= DIAGNOSTICS_SUNSET_MS;
}

export async function enforceDiagnosticsSunset(
  request: FastifyRequest,
  _reply: FastifyReply,
): Promise<void> {
  const path = request.url.split("?")[0];
  const route = request.routeOptions.url;
  const diagnostic =
    path === "/v1/csp-report" ||
    path === "/v1/frame-diag" ||
    route === "/v1/csp-report" ||
    route === "/v1/frame-diag";
  if (diagnostic && diagnosticsExpired()) {
    throw new HttpError(404, "NOT_FOUND", "not found");
  }
}

function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const LOG_STRIP = /[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;

const CSP_DIRECTIVES = new Set([
  "base-uri",
  "block-all-mixed-content",
  "child-src",
  "connect-src",
  "default-src",
  "font-src",
  "form-action",
  "frame-ancestors",
  "frame-src",
  "img-src",
  "manifest-src",
  "media-src",
  "navigate-to",
  "object-src",
  "plugin-types",
  "prefetch-src",
  "report-to",
  "report-uri",
  "require-trusted-types-for",
  "sandbox",
  "script-src",
  "script-src-attr",
  "script-src-elem",
  "style-src",
  "style-src-attr",
  "style-src-elem",
  "trusted-types",
  "upgrade-insecure-requests",
  "worker-src",
]);

function stripLogChars(value: string): string {
  return value.replace(LOG_STRIP, "");
}

function text(value: unknown): string {
  return typeof value === "string" ? stripLogChars(value).slice(0, FIELD_LIMIT) : "";
}

/** Keep a known CSP directive name, including a legacy value that starts with one. */
function directiveName(value: unknown): string {
  if (typeof value !== "string") return "";
  const clean = stripLogChars(value).trim().toLowerCase();
  const name = clean.split(/\s+/, 1)[0] ?? "";
  return CSP_DIRECTIVES.has(name) ? name : "";
}

function originOnly(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const clean = stripLogChars(value).trim();
  if (!clean) return "";
  if (CSP_KEYWORDS.has(clean)) return clean;
  try {
    const url = new URL(clean);
    // Preserve custom app schemes used by mobile webviews, without paths or queries.
    if (url.protocol === "blob:" && url.origin !== "null") return text(url.origin);
    if (url.host) {
      if (url.origin !== "null") return text(url.origin);
      return text(url.protocol + "//" + url.host);
    }
    return text(url.protocol);
  } catch {
    return "";
  }
}

function invalid(message = "invalid diagnostic report"): never {
  throw new HttpError(400, "INVALID_REQUEST", message);
}

export const diagnosticRoutes: FastifyPluginAsync = async (app) => {
  const limiter = new RateLimiter();
  const key = randomBytes(32);
  const ipHash = (request: FastifyRequest) =>
    createHmac("sha256", key).update(request.ip).digest("hex").slice(0, 16);

  const parse = (
    _request: FastifyRequest,
    body: string | Buffer,
    done: (err: Error | null, value?: unknown) => void,
  ) => {
    try {
      done(null, JSON.parse(body.toString()));
    } catch {
      done(new HttpError(400, "INVALID_REQUEST", "invalid JSON body"));
    }
  };
  for (const type of [
    "application/csp-report",
    "application/reports+json",
    "application/json",
    "text/plain",
  ]) {
    app.addContentTypeParser(type, { parseAs: "string" }, parse);
  }

  app.addHook("onRequest", async (request, reply) => {
    await enforceDiagnosticsSunset(request, reply);
    if (request.method !== "POST") return;
    const route = request.routeOptions.url ?? request.url.split("?")[0];
    limiter.hit(`diagnostic:${route}:${ipHash(request)}`, 20, 60_000);
  });

  app.post("/v1/csp-report", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const body = request.body;
    let reports: RecordValue[] = [];
    if (record(body) && record(body["csp-report"])) {
      reports = [body["csp-report"]];
    } else if (Array.isArray(body)) {
      if (body.length > MAX_REPORTS) invalid("too many diagnostic reports");
      for (const item of body) {
        if (!record(item)) invalid();
        if (item.type !== "csp-violation") continue;
        if (!record(item.body)) invalid();
        reports.push({
          ...item.body,
          url: item.url,
          userAgent: item.user_agent,
        });
      }
    } else {
      invalid();
    }

    for (const report of reports) {
      if (diagnosticsExpired()) throw new HttpError(404, "NOT_FOUND", "not found");
      if (!takeLogToken()) break;
      const userAgent = request.headers["user-agent"];
      app.log.info(
        {
          tag: "csp_violation",
          effectiveDirective: directiveName(report["effective-directive"] ?? report.effectiveDirective),
          violatedDirective: directiveName(report["violated-directive"] ?? report.violatedDirective),
          blockedUri: originOnly(report["blocked-uri"] ?? report.blockedURL),
          documentUri: originOnly(report["document-uri"] ?? report.documentURL ?? report.url),
          referrer: originOnly(report.referrer),
          sourceFile: originOnly(report["source-file"] ?? report.sourceFile),
          userAgent: text(userAgent ?? report.userAgent),
          requestOrigin: originOnly(request.headers.origin),
          ipHash: ipHash(request),
        },
        "csp_violation",
      );
    }
    return reply.code(204).send();
  });

  app.post("/v1/frame-diag", { bodyLimit: BODY_LIMIT }, async (request, reply) => {
    const body = request.body;
    const staticPage = record(body) && body.diagnosticPage === true;
    if (
      !record(body) ||
      typeof body.framed !== "boolean" ||
      (body.parentDiffers !== undefined && typeof body.parentDiffers !== "boolean") ||
      !Array.isArray(body.ancestorOrigins) ||
      body.ancestorOrigins.length > 16 ||
      !(staticPage
        ? body.ethereum === undefined && body.hashconnect === undefined
        : typeof body.ethereum === "boolean" && typeof body.hashconnect === "boolean") ||
      typeof body.timestamp !== "string"
    ) {
      invalid();
    }
    const timestamp = Date.parse(body.timestamp as string);
    if (!Number.isFinite(timestamp)) invalid();
    if (
      staticPage &&
      (typeof body.hederaIframeResponse !== "boolean" ||
        typeof body.hederaIframeResponseOrigin !== "string")
    ) {
      invalid();
    }

    if (diagnosticsExpired()) throw new HttpError(404, "NOT_FOUND", "not found");
    if (!takeLogToken()) return reply.code(204).send();

    app.log.info(
      {
        tag: "frame_diag",
        framed: body.framed,
        ...(typeof body.parentDiffers === "boolean" ? { parentDiffers: body.parentDiffers } : {}),
        ancestorOrigins: (body.ancestorOrigins as unknown[]).map(originOnly),
        referrerOrigin: originOnly(body.referrerOrigin),
        userAgent: text(body.userAgent ?? request.headers["user-agent"]),
        ...(staticPage
          ? {
              diagnosticPage: true,
              hederaIframeResponse: body.hederaIframeResponse,
              hederaIframeResponseOrigin: originOnly(body.hederaIframeResponseOrigin),
            }
          : { ethereum: body.ethereum, hashconnect: body.hashconnect }),
        origin: originOnly(body.origin),
        timestamp: new Date(timestamp).toISOString(),
        ipHash: ipHash(request),
      },
      "frame_diag",
    );
    return reply.code(204).send();
  });
};
