import { createHmac, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { HttpError } from "../errors.js";
import { RateLimiter } from "../rate-limit.js";

const BODY_LIMIT = 16 * 1024;
const FIELD_LIMIT = 512;
const MAX_REPORTS = 20;

type RecordValue = Record<string, unknown>;

function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.slice(0, FIELD_LIMIT) : "";
}

function originOnly(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  try {
    const url = new URL(value);
    // Preserve custom app schemes used by mobile webviews, without paths or queries.
    if (url.origin === "null") {
      if (url.host && value.toLowerCase().startsWith(url.protocol + "//")) {
        return text(url.protocol + "//" + url.host);
      }
      return text(url.protocol);
    }
    return text(url.origin);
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

  app.addHook("onRequest", async (request) => {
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
      const userAgent = request.headers["user-agent"];
      app.log.info(
        {
          tag: "csp_violation",
          effectiveDirective: text(report["effective-directive"] ?? report.effectiveDirective),
          violatedDirective: text(report["violated-directive"] ?? report.violatedDirective),
          blockedUri: text(report["blocked-uri"] ?? report.blockedURL),
          documentUri: text(report["document-uri"] ?? report.documentURL ?? report.url),
          referrer: text(report.referrer),
          sourceFile: text(report["source-file"] ?? report.sourceFile),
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

    app.log.info(
      {
        tag: "frame_diag",
        framed: body.framed,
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
