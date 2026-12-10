import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyRatchetTree } from "@gram/protocol";
import { createCommit } from "ts-mls";
import {
  addProposals,
  createSpikeContext,
  exportedRatchetTree,
  generateDevice,
  loadSuite,
  mlsContext,
  openGroup,
} from "../src/index.js";

interface Manifest {
  trees: { leaves: number; file: string; bytes: number; firstByte: number; sha256: string }[];
}

const vectorDir = new URL("../vectors/ratchet-trees/", import.meta.url);

describe("real ts-mls ratchet trees are not references", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("manifest.json", vectorDir), "utf8"),
  ) as Manifest;

  it("classifies the committed 2, 8, 500, and 2,500 leaf trees as inline TLS", () => {
    expect(manifest.trees.map((tree) => tree.leaves)).toEqual([2, 8, 500, 2500]);
    for (const tree of manifest.trees) {
      const bytes = new Uint8Array(readFileSync(new URL(tree.file, vectorDir)));
      expect(bytes.length, String(tree.leaves)).toBe(tree.bytes);
      expect(bytes[0], String(tree.leaves)).toBe(tree.firstByte);
      expect(bytes[0], String(tree.leaves)).not.toBe(0x01);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(tree.sha256);
      expect(classifyRatchetTree(bytes)?.form, String(tree.leaves)).toBe("tls");
    }
  });

  it("classifies a freshly built 2-leaf and 8-leaf tree as inline TLS", async () => {
    for (const leaves of [2, 8]) {
      const bytes = await liveTree(leaves);
      expect(bytes[0]).not.toBe(0x01);
      expect(bytes.length).not.toBe(59);
      expect(classifyRatchetTree(bytes)?.form).toBe("tls");
    }
  });
});

async function liveTree(leaves: number): Promise<Uint8Array> {
  const suite = await loadSuite();
  const ctx = createSpikeContext(suite);
  const devices = [];
  for (let i = 1; i <= leaves; i++) {
    devices.push(await generateDevice(ctx, "testnet", `0.0.${i}`));
  }
  const creator = devices[0];
  if (!creator) throw new Error("no creator");
  const state = await openGroup(ctx, creator, false);
  const joiners = devices.slice(1);
  const proposals = await addProposals(
    ctx,
    state,
    joiners.map((device) => device.publicPackage),
    ctx.directory.head(),
  );
  const committed = await createCommit({
    context: mlsContext(ctx, state, ctx.directory.head()),
    state,
    extraProposals: proposals,
    ratchetTreeExtension: false,
  });
  return exportedRatchetTree(ctx, committed.newState);
}
