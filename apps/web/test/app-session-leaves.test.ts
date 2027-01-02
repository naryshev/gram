import { describe, expect, it } from "vitest";
import { nodeTypes, type ClientState } from "ts-mls";
import { sessionAppsFromState } from "../src/lib/app-session-leaves.js";

const APP = "dapp_" + "a".repeat(32);
const te = new TextEncoder();

function leaf(identity: string, credentialType = 1) {
  return { nodeType: nodeTypes.leaf, leaf: { credential: { credentialType, identity: te.encode(identity) } } };
}

function state(nodes: unknown[]): ClientState {
  return { ratchetTree: nodes } as unknown as ClientState;
}

describe("sessionAppsFromState", () => {
  it("reads app ids only from well-formed mainnet /ses: leaves", () => {
    const tree = [
      leaf(`hedera:mainnet:0.0.1234/ses:${APP}:0123456789abcdef`),
      null,
      leaf("hedera:mainnet:0.0.1234/dev:0123456789abcdef"),
      null,
      leaf(`hedera:testnet:0.0.1234/ses:${APP}:0123456789abcdef`),
      null,
      leaf(`hedera:mainnet:0.0.01234/ses:${"dapp_" + "b".repeat(32)}:0123456789abcdef`),
      null,
      leaf(`hedera:mainnet:0.0.1234/ses:${"dapp_" + "c".repeat(32)}:0123456789abcdef`, 2),
      null,
      { nodeType: nodeTypes.parent },
    ];
    expect(sessionAppsFromState(state(tree))).toEqual([APP]);
  });
});
