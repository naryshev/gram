import { describe, expect, it } from "vitest";
import {
  bookmarkFriend,
  isFriend,
  listFriends,
  unbookmarkFriend,
  updateFriend,
} from "../src/lib/friends.js";
import { clearGramLocalData } from "../src/lib/keystore-idb.js";
import { EVM_ACCOUNT_MESSAGE, parseAccountId } from "../src/lib/account.js";

describe("Friends bookmarks", () => {
  it("adds, edits, removes, and isolates bookmarks per connected account", async () => {
    bookmarkFriend("0.0.100", "0.0.200", { nickname: "Ada", note: "mainnet pal" });
    expect(isFriend("0.0.100", "0.0.200")).toBe(true);
    expect(listFriends("0.0.100")[0]?.nickname).toBe("Ada");
    updateFriend("0.0.100", "0.0.200", { nickname: "Ada L", note: "updated" });
    expect(listFriends("0.0.100")[0]).toMatchObject({ nickname: "Ada L", note: "updated" });
    expect(listFriends("0.0.999")).toEqual([]);
    unbookmarkFriend("0.0.100", "0.0.200");
    expect(isFriend("0.0.100", "0.0.200")).toBe(false);
    bookmarkFriend("0.0.100", "0.0.300", { nickname: "Bea" });
    await clearGramLocalData();
    expect(listFriends("0.0.100")).toEqual([]);
  });

  it("rejects a 0x address as a Friend account", () => {
    const parsed = parseAccountId("0x52908400098527886E0F7030069857D2E4169EE7");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toBe(EVM_ACCOUNT_MESSAGE);
    expect(() => bookmarkFriend("0.0.100", "0x52908400098527886E0F7030069857D2E4169EE7")).toThrow(
      EVM_ACCOUNT_MESSAGE,
    );
  });
});
