import { describe, expect, it } from "vitest";
import { isVerifyMode } from "../src/adapters/verify-runtime.js";

describe("verify runtime guard", () => {
  it("stays off unless VITE_GRAM_VERIFY=1", () => {
    expect(import.meta.env.DEV).toBe(true);
    expect(isVerifyMode()).toBe(false);
  });
});
