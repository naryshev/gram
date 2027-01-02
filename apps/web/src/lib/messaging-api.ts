import { readStoredTokens } from "./api-session.js";
import { gramApiUrl } from "./config.js";

export class MessagingApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(`request failed with status ${status}`);
    this.name = "MessagingApiError";
    this.status = status;
    this.code = code;
  }
}

export interface MessagingApi {
  configured(): boolean;
  get(account: string, path: string, auth?: boolean): Promise<unknown>;
  send(account: string, method: "PUT" | "DELETE" | "POST", path: string, body?: unknown): Promise<unknown>;
}

export function createMessagingApi(options: { baseUrl?: string | null; fetch?: typeof fetch } = {}): MessagingApi {
  const baseUrl = options.baseUrl === undefined ? gramApiUrl() : options.baseUrl;
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));

  async function call(account: string, method: string, path: string, auth: boolean, body?: unknown): Promise<unknown> {
    if (!baseUrl) throw new MessagingApiError(0, "NOT_CONFIGURED");
    const headers: Record<string, string> = { accept: "application/json" };
    if (auth) {
      const token = readStoredTokens(account)?.access;
      if (!token) throw new MessagingApiError(401, "UNAUTHORIZED");
      headers.authorization = `Bearer ${token}`;
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetchImpl(baseUrl.replace(/\/$/, "") + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      let code = "HTTP_ERROR";
      try {
        const parsed = (await response.json()) as { error?: { code?: unknown } };
        if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      } catch {
        code = "HTTP_ERROR";
      }
      throw new MessagingApiError(response.status, code);
    }
    if (response.status === 204) return undefined;
    return (await response.json()) as unknown;
  }

  return {
    configured: () => Boolean(baseUrl),
    get: (account, path, auth = true) => call(account, "GET", path, auth),
    send: (account, method, path, body) => call(account, method, path, true, body),
  };
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
