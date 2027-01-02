import { describe, expect, it } from "vitest";
import {
  HASHPACK_FRAME_ORIGINS,
  isHashPackFrame,
  parentFrameOrigin,
  selectConnectionPath,
} from "../src/lib/hashpack-frame.js";

function fakeWindow(options: {
  framed: boolean;
  ancestor?: string;
  referrer?: string;
}): Window & typeof globalThis {
  const self = {} as Window;
  const top = options.framed ? ({} as Window) : self;
  return {
    self,
    top,
    location: {
      ancestorOrigins: options.ancestor ? [options.ancestor] : undefined,
    },
    document: { referrer: options.referrer ?? "" },
  } as unknown as Window & typeof globalThis;
}

describe("HashPack frame detection", () => {
  it("allows only the verified HashPack wallet origin", () => {
    expect([...HASHPACK_FRAME_ORIGINS]).toEqual(["https://wallet.hashpack.app"]);
  });

  it("does not treat a top-level page as a HashPack frame", () => {
    const win = fakeWindow({ framed: false, ancestor: "https://wallet.hashpack.app" });
    expect(parentFrameOrigin(win)).toBeNull();
    expect(isHashPackFrame(win)).toBe(false);
    expect(selectConnectionPath(win)).toBe("walletconnect-modal");
  });

  it("selects the in-wallet path when the parent origin is wallet.hashpack.app", () => {
    const win = fakeWindow({ framed: true, ancestor: "https://wallet.hashpack.app" });
    expect(parentFrameOrigin(win)).toBe("https://wallet.hashpack.app");
    expect(isHashPackFrame(win)).toBe(true);
    expect(selectConnectionPath(win)).toBe("hashpack-iframe");
  });

  it("keeps the QR / deep-link path for other frame parents", () => {
    const win = fakeWindow({ framed: true, ancestor: "https://evil.example" });
    expect(isHashPackFrame(win)).toBe(false);
    expect(selectConnectionPath(win)).toBe("walletconnect-modal");
  });

  it("uses the referrer origin when ancestorOrigins is unavailable", () => {
    const win = fakeWindow({
      framed: true,
      referrer: "https://wallet.hashpack.app/dapp-browser",
    });
    expect(parentFrameOrigin(win)).toBe("https://wallet.hashpack.app");
    expect(selectConnectionPath(win)).toBe("hashpack-iframe");
  });
});
