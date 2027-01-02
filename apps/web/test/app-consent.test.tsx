import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encodeBase64Url } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { useSession } from "../src/state/session.js";
import { writeStoredTokens } from "../src/lib/api-session.js";
import { validContextTitle, displayDomain } from "../src/lib/app-text.js";
import { resetAppConsent } from "../src/lib/app-consent-store.js";
import { composerRuntime } from "./composer-runtime.js";
const leafApps = vi.hoisted(() => ({ apps: [] as string[] }));
vi.mock("../src/lib/app-session-leaves.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/app-session-leaves.js")>()),
  readThreadSessionApps: async () => leafApps.apps,
}));
import { renderApp } from "./render-app.js";

const SELF = "0.0.1234";
const PEER = "0.0.5678";
const OWNER = "0.0.4242";
const APP = "dapp_" + "a".repeat(32);
const APP2 = "dapp_" + "b".repeat(32);
const CONV = "convAAAAAAAAAAAAAAAAAA";
const HANDLE = "handleBBBBBBBBBBBBBBBB";

const b64 = (b: Uint8Array) => encodeBase64Url(b);


async function registryEntry(appId: string, name: string, domains: string[], status = "approved") {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const wallet = PrivateKey.generateED25519();
  const signing = ed25519.utils.randomSecretKey();
  const signingPub = b64(ed25519.getPublicKey(signing));
  const text = [
    "gram: register notification dapp",
    "v: 1",
    "server: app.usegram.app",
    "network: mainnet",
    `dapp-id: ${appId}`,
    `account: ${OWNER}`,
    `name: ${name}`,
    `domains: ${domains.join(",")}`,
    `signing-key-ed25519: ${signingPub}`,
    `nonce: ${"0".repeat(32)}`,
    "expires-at: 2027-01-01T00:00:00Z",
    "Signing this message registers the dApp, domains and signing key above with Gram. It does not move funds or authorize any transaction.",
  ].join("\n");
  const prefix = new TextEncoder().encode(`\x19Hedera Signed Message:\n${text.length}${text}`);
  const keyId = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", ed25519.getPublicKey(signing))).subarray(0, 16));
  return {
    signing,
    keyId,
    walletKeyHex: wallet.publicKey.toStringRaw(),
    entry: {
      dappId: appId,
      name,
      account: OWNER,
      domains,
      status,
      senderClass: "standard",
      signingKey: { keyId, publicKey: signingPub, alg: "Ed25519" },
      registration: {
        text,
        walletSignature: b64(wallet.sign(prefix)),
        walletKeyType: "ed25519",
        walletPublicKeyHex: wallet.publicKey.toStringRaw(),
      },
      signingKeySignature: b64(ed25519.sign(new TextEncoder().encode("gram/notify/register-key/v1\n" + text), signing)),
      revision: 1,
      approvedAt: "2026-12-30T00:00:00Z",
    },
  };
}

interface Server {
  caps: Record<string, boolean>;
  registry: Record<string, unknown>;
  apps: Array<{ appId: string; chat: string; notify: string }>;
  contexts: unknown[];
  calls: Array<{ method: string; path: string }>;
}

let server: Server;
let ownerKeys: Map<string, string>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  ownerKeys = new Map();
  server = { caps: { appConsent: true, conversationContext: true }, registry: {}, apps: [], contexts: [], calls: [] };
  sessionStorage.clear();
  localStorage.clear();
  writeStoredTokens(SELF, { access: "access-self", refresh: "refresh-self" });
  useSession.getState().setSession(createMemorySession({ accountId: SELF }));
  useSession.setState({
    threads: {
      [PEER]: [{ from: PEER, text: "hello from peer", id: "m1" }],
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "https://gram.test");
      const method = init?.method ?? "GET";
      server.calls.push({ method, path: url.pathname });
      const p = url.pathname;
      if (p === "/v1/capabilities") return json(server.caps);
      const reg = /^\/v1\/notify\/dapps\/(dapp_[0-9a-f]{32})$/.exec(p);
      if (reg) return server.registry[reg[1]!] ? json(server.registry[reg[1]!]) : json({}, 404);
      if (p === "/v1/me/apps") return json({ apps: server.apps.map((a) => ({ ...a, app: null, updatedAt: null })), nextCursor: null });
      const revoke = /^\/v1\/me\/apps\/(dapp_[0-9a-f]{32})\/chat$/.exec(p);
      if (revoke && method === "DELETE") {
        server.apps = server.apps.map((a) => (a.appId === revoke[1] ? { ...a, chat: "revoked" } : a));
        server.contexts = [];
        return json({ appId: revoke[1], chat: "revoked" });
      }
      if (p === "/v1/conversations") {
        return json({ conversations: [{ id: CONV, kind: "dm", members: [SELF, PEER] }] });
      }
      if (p === `/v1/conversations/${CONV}/context`) return json({ contexts: server.contexts });
      if (p.startsWith("/v1/directory/")) return json({ devices: [] });
      return json({}, 404);
    }),
  );
});

afterEach(() => {
  resetAppConsent();
  vi.unstubAllGlobals();
});

function runtime(sessionApps: string[] = []) {
  const rt = composerRuntime();
  rt.apiUrl = "https://gram.test";
  rt.mirror = {
    async getAccount(accountId: string) {
      const keyHex = ownerKeys.get(accountId);
      return { accountId, tinybars: 1n, hbar: "0", keyType: keyHex ? "ED25519" : "UNSUPPORTED", keyHex: keyHex ?? null } as never;
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  leafApps.apps = sessionApps;
  return rt;
}

async function addApp(appId: string, name: string, domains: string[], status = "approved") {
  const reg = await registryEntry(appId, name, domains, status);
  ownerKeys.set(OWNER, reg.walletKeyHex);
  server.registry[appId] = reg.entry;
  return reg;
}

describe("context title validation", () => {
  it("rejects control, bidi, zero-width and tag characters instead of stripping", () => {
    expect(validContextTitle("Listing #123")).toBe("Listing #123");
    for (const bad of ["a\u202Eb", "a\u200Bb", "a\u2066b", "a\u061Cb", "a\uFEFFb", "a\u{E0041}b", "a\nb", "a\u00ADb", "   "]) {
      expect(validContextTitle(bad)).toBeNull();
    }
    expect(validContextTitle("e\u0301")).toBeNull();
    expect(validContextTitle("x".repeat(121))).toBeNull();
    for (const cp of [0x115f, 0x1160, 0x3164, 0xffa0, 0x034f, 0x17b4, 0x17b5, 0xfe0f, 0xe0100, 0x180b, 0x180d, 0x2800]) {
      expect(validContextTitle("Listing" + String.fromCodePoint(cp) + " #123")).toBeNull();
    }
    expect(validContextTitle("\u3164\u3164")).toBeNull();
  });

  it("shows punycode domains in both forms", () => {
    expect(displayDomain("xn--mnchen-3ya.de")).toBe("münchen.de (xn--mnchen-3ya.de)");
    expect(displayDomain("hashpop.io")).toBe("hashpop.io");
  });

  it("shows only the ASCII form when a decoded punycode label has invisible characters", () => {
    const filler = "xn--" + "ab-3w4a";
    expect(displayDomain(`${filler}.com`)).toBe(`${filler}.com`);
    const vs = "xn--ab-372n";
    expect(displayDomain(`${vs}.com`)).toBe(`${vs}.com`);
  });
});

describe("app consent wallet UI", () => {
  it("shows via <App> only from a /ses: leaf plus the verified registry", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.contexts = [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed: null, app: { appId: APP, name: "Evil Name", senderClass: "standard" } }];
    renderApp(`/chats/${PEER}`, runtime([APP]));
    expect((await screen.findAllByText("via Hashpop (hashpop.io)")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Evil Name/)).toBeNull();
  });

  it("does not show via <App> from server link metadata without a /ses: leaf", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.contexts = [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed: null }];
    renderApp(`/chats/${PEER}`, runtime([]));
    expect(await screen.findByText("Provided by Hashpop (hashpop.io)")).toBeInTheDocument();
    expect(screen.queryByText(/^via /)).toBeNull();
  });

  it("hides the app when the registry entry is not verified", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"], "suspended");
    server.contexts = [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed: null }];
    renderApp(`/chats/${PEER}`, runtime([APP]));
    await waitFor(() => expect(server.calls.some((c) => c.path === `/v1/conversations/${CONV}/context`)).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/Hashpop/)).toBeNull();
    expect(screen.queryByTestId("app-thread-banner")).toBeNull();
  });

  it("puts an app-started first contact into Requests until the app is allowed", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.apps = [{ appId: APP, chat: "none", notify: "none" }];
    renderApp("/chats", runtime([APP]));
    const section = await screen.findByRole("region", { name: "App chat requests" });
    expect(within(section).getByText("via Hashpop (hashpop.io)")).toBeInTheDocument();
    expect(within(section).queryByRole("button", { name: /allow/i })).toBeNull();
  });

  it("keeps an app chat out of Requests once the app is allowed", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.apps = [{ appId: APP, chat: "allowed", notify: "none" }];
    server.contexts = [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed: null }];
    renderApp("/chats", runtime([APP]));
    expect((await screen.findAllByText("via Hashpop (hashpop.io)")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("region", { name: "App chat requests" })).toBeNull();
  });

  it("revoke in Settings → Connected Apps removes chat consent", async () => {
    const user = userEvent.setup();
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    await addApp(APP2, "Other", ["other.example"]);
    server.apps = [
      { appId: APP, chat: "allowed", notify: "none" },
      { appId: APP2, chat: "revoked", notify: "none" },
    ];
    renderApp("/settings/privacy", runtime());
    const section = await screen.findByTestId("connected-apps");
    expect(within(section).getByRole("heading", { name: "Connected Apps" })).toBeInTheDocument();
    expect(within(section).queryByRole("button", { name: /allow/i })).toBeNull();
    await user.click(within(section).getByRole("button", { name: "Revoke" }));
    await waitFor(() =>
      expect(server.calls.some((c) => c.method === "DELETE" && c.path === `/v1/me/apps/${APP}/chat`)).toBe(true),
    );
    await waitFor(() => expect(within(screen.getByTestId("connected-apps")).getAllByText(/Chat revoked/).length).toBe(2));
  });

  it("hides all app UI when the capabilities are off", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.caps = { appConsent: false, conversationContext: false };
    server.apps = [{ appId: APP, chat: "allowed", notify: "none" }];
    renderApp("/settings/privacy", runtime([APP]));
    await screen.findByText("Send read receipts");
    await waitFor(() => expect(server.calls.some((c) => c.path === "/v1/capabilities")).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("connected-apps")).toBeNull();
    expect(server.calls.some((c) => c.path === "/v1/me/apps")).toBe(false);
  });
});


describe("app-facing identifiers and host messages", () => {
  it("never renders the global conversation id or the app handle", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.contexts = [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed: null }];
    renderApp(`/chats/${PEER}`, runtime([APP]));
    await screen.findByText("Provided by Hashpop (hashpop.io)");
    expect(document.body.innerHTML).not.toContain(CONV);
    expect(document.body.innerHTML).not.toContain(HANDLE);
  });

  it("does not grant consent from a host postMessage or URL parameter", async () => {
    await addApp(APP, "Hashpop", ["hashpop.io"]);
    server.apps = [{ appId: APP, chat: "none", notify: "none" }];
    server.contexts = [{ conversationId: CONV, conversationHandle: HANDLE, appId: APP, revision: 1, updatedAt: null, sealed: null }];
    renderApp(`/chats/${PEER}?consent=allowed&app=${APP}`, runtime([APP]));
    window.postMessage({ gram: "embed", v: 1, type: "consent", appId: APP, state: "allowed" }, "*");
    await screen.findByText("Provided by Hashpop (hashpop.io)");
    await new Promise((r) => setTimeout(r, 50));
    expect(server.calls.some((c) => c.method === "PUT" && c.path.startsWith("/v1/me/apps/"))).toBe(false);
    expect(screen.queryByRole("button", { name: /^allow/i })).toBeNull();
  });
});
