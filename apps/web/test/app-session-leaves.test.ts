import { describe, expect, it, vi } from "vitest";
import { nodeTypes, type ClientState } from "ts-mls";
import {
  APP_SESSION_GRANT_EXTENSION_TYPE,
  APP_SESSION_SCOPE,
  buildAppSessionGrantText,
  encodeAppSessionLeafExtension,
  deriveDeviceId,
} from "@gram/protocol";
const flags = vi.hoisted(() => ({ sessions: true }));
vi.mock("@gram/protocol", async (importOriginal) => {
  const orig = await importOriginal<typeof import("@gram/protocol")>();
  return {
    ...orig,
    get EMBED_SESSIONS_ENABLED() {
      return flags.sessions;
    },
  };
});

import { sessionAppsFromState } from "../src/lib/app-session-leaves.js";

const APP = "dapp_0123456789abcdef0123456789abcdef";
const ACCOUNT = "0.0.9690555";
const SESSION = deriveDeviceId(Uint8Array.from("3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29".match(/../g)!, (h) => parseInt(h, 16)));
const te = new TextEncoder();

function grantExtension(appId = APP, account = ACCOUNT) {
  const grantText = buildAppSessionGrantText({
    network: "mainnet",
    account,
    appId,
    origin: "https://hashpop.io",
    sessionId: SESSION,
    sessionSigningKeyHex: "3b6a27bcceb6a42d62a3a8d02a6f0d73653215771de243a63ac048a18b59da29",
    sessionContextKeyHex: "aa".repeat(32),
    scope: APP_SESSION_SCOPE,
    purpose: "new",
    firstIssuedAt: "2027-01-01T19:00:00Z",
    requestId: "cd".repeat(16),
    grantor: "wallet",
    issuedAt: "2027-01-01T19:00:00Z",
    expiresAt: "2027-01-08T19:00:00Z",
    nonce: "ab".repeat(16),
  });
  return {
    extensionType: APP_SESSION_GRANT_EXTENSION_TYPE,
    extensionData: encodeAppSessionLeafExtension({
      grants: [{ grantText, signature: new Uint8Array(64), pop: new Uint8Array(64) }],
    }),
  };
}

function leaf(identity: string, extensions: unknown[] = [], credentialType = 1) {
  return {
    nodeType: nodeTypes.leaf,
    leaf: { credential: { credentialType, identity: te.encode(identity) }, extensions },
  };
}

const state = (nodes: unknown[]) => ({ ratchetTree: nodes }) as unknown as ClientState;
const ses = (account = ACCOUNT, app = APP) => `hedera:mainnet:${account}/ses:${app}:${SESSION}`;

describe("sessionAppsFromState", () => {
  it("reads app ids only from /ses: leaves with a matching grant extension", () => {
    expect(sessionAppsFromState(state([leaf(ses(), [grantExtension()])]))).toEqual([APP]);
  });

  it("shows no app ids while EMBED_SESSIONS_ENABLED is off", () => {
    flags.sessions = false;
    try {
      expect(sessionAppsFromState(state([leaf(ses(), [grantExtension()])]))).toEqual([]);
    } finally {
      flags.sessions = true;
    }
  });

  it("ignores /ses: leaves without a grant extension or with a grant for another app", () => {
    expect(sessionAppsFromState(state([leaf(ses())]))).toEqual([]);
    expect(sessionAppsFromState(state([leaf(ses(), [grantExtension("dapp_" + "b".repeat(32))])]))).toEqual([]);
  });

  it("ignores device leaves, other networks, non-canonical accounts and non-basic credentials", () => {
    const tree = [
      leaf("hedera:mainnet:0.0.1234/dev:0123456789abcdef", [grantExtension()]),
      null,
      leaf(`hedera:testnet:${ACCOUNT}/ses:${APP}:${SESSION}`, [grantExtension()]),
      null,
      leaf(`hedera:mainnet:0.0.09690555/ses:${APP}:${SESSION}`, [grantExtension()]),
      null,
      leaf(ses(), [grantExtension()], 2),
    ];
    expect(sessionAppsFromState(state(tree))).toEqual([]);
  });
});
