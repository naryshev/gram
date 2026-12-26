import { describe, expect, it, vi } from "vitest";
import {
  createHashPackProfileProvider,
  createKabilaProfileProvider,
  parseHashPackProfile,
  parseKabilaProfile,
  resolveWalletProfile,
  viewProfile,
} from "../src/lib/profile.js";

describe("wallet profile metadata", () => {
  it("parses HashPack display name and https avatar", () => {
    expect(
      parseHashPackProfile("0.0.1234", {
        username: { name: "user.hbar" },
        profilePicture: { thumbUrl: "https://cdn.example/pfp.png" },
        bio: "hello",
      }),
    ).toEqual({
      accountId: "0.0.1234",
      displayName: "user.hbar",
      avatarUrl: "https://cdn.example/pfp.png",
      bio: "hello",
      sourceWallet: "HashPack",
    });
  });

  it("parses Kabila name and converts ipfs avatars to https", () => {
    expect(
      parseKabilaProfile("0.0.1056380", {
        idAccount: "0.0.1056380",
        name: "hakkaofdev",
        image: "ipfs://bafybeigdyrzt5examplecid",
        description: "builder",
      }),
    ).toEqual({
      accountId: "0.0.1056380",
      displayName: "hakkaofdev",
      avatarUrl: "https://ipfs.io/ipfs/bafybeigdyrzt5examplecid",
      bio: "builder",
      sourceWallet: "Kabila",
    });
  });

  it("never looks up a 0x address", async () => {
    const fetchImpl = vi.fn();
    const hashpack = createHashPackProfileProvider();
    const kabila = createKabilaProfileProvider();
    await expect(hashpack.getProfile("0xabc", fetchImpl)).resolves.toBeNull();
    await expect(kabila.getProfile("0xabc", fetchImpl)).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back to the 0.0.x ID when no wallet profile is configured", () => {
    expect(viewProfile("0.0.55", null)).toEqual({
      accountId: "0.0.55",
      displayName: "0.0.55",
      avatarUrl: null,
      bio: null,
      sourceWallet: null,
      source: "fallback",
    });
  });

  it("keeps the verified account ID beside a wallet display name", () => {
    const view = viewProfile("0.0.1234", {
      accountId: "0.0.1234",
      displayName: "user.hbar",
      avatarUrl: "https://cdn.example/pfp.png",
      bio: null,
      sourceWallet: "HashPack",
    });
    expect(view.displayName).toBe("user.hbar");
    expect(view.accountId).toBe("0.0.1234");
    expect(view.source).toBe("wallet");
  });

  it("resolves the first configured wallet profile by default", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("hashpack")) {
        return new Response(JSON.stringify({ username: { name: null }, profilePicture: null }), {
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          idAccount: "0.0.77",
          name: "kabila-user",
          image: "https://cdn.example/kabila.png",
        }),
        { status: 200 },
      );
    });

    const profile = await resolveWalletProfile(
      "0.0.77",
      [createHashPackProfileProvider(), createKabilaProfileProvider()],
      fetchImpl,
    );
    expect(profile).toMatchObject({
      accountId: "0.0.77",
      displayName: "kabila-user",
      sourceWallet: "Kabila",
    });
  });
});
