import { describe, expect, it } from "vitest";
import {
  APP_SESSION_HEADER,
  APP_SESSION_PREFIX,
  APP_SESSION_REVOKE_HEADER,
  APP_SESSION_REVOKE_PREFIX,
  APP_SESSION_SERVICE_REVOKE_HEADER,
  APP_SESSION_SERVICE_REVOKE_PREFIX,
  HISTORY_BACKUP_HEADER,
  HISTORY_BACKUP_PREFIX,
  WALLET_SIGN_KNOWN_HEADERS,
  WALLET_SIGN_MAX_BYTES,
  isWalletSignText,
  parseDeviceResetText,
  parseManageDevicesListText,
  buildDeviceResetText,
  buildManageDevicesListText,
} from "../src/index.js";

describe("wallet sign text rules", () => {
  it("exports one history-backup header", () => {
    expect(HISTORY_BACKUP_HEADER).toBe("gram: history-backup v1");
    expect(HISTORY_BACKUP_PREFIX).toBe("gram: history-backup v1\n");
    expect(APP_SESSION_HEADER).toBe("gram: app session v1");
    expect(APP_SESSION_PREFIX).toBe("gram: app session v1\n");
    expect(APP_SESSION_REVOKE_HEADER).toBe("gram: revoke app session v1");
    expect(APP_SESSION_REVOKE_PREFIX).toBe("gram: revoke app session v1\n");
    expect(APP_SESSION_SERVICE_REVOKE_HEADER).toBe("gram: service revoke app session v1");
    expect(APP_SESSION_SERVICE_REVOKE_PREFIX).toBe("gram: service revoke app session v1\n");
    expect(WALLET_SIGN_KNOWN_HEADERS).toContain("gram/app/admin/v1");
    expect(WALLET_SIGN_KNOWN_HEADERS).toContain("gram: register app v1");
    expect(WALLET_SIGN_KNOWN_HEADERS).toContain("gram/app/manage/v1");
    expect(WALLET_SIGN_KNOWN_HEADERS).toContain("gram/app/keys/revoke-all/v1");
    expect(WALLET_SIGN_KNOWN_HEADERS).toContain("gram: register business server device v1");
    expect(WALLET_SIGN_KNOWN_HEADERS).toContain("gram/business-devices/revoke-all/v1");
    expect(WALLET_SIGN_KNOWN_HEADERS).not.toContain("gram/notify/admin/v1");
  });

  it("accepts printable ASCII plus LF and rejects controls and oversized text", () => {
    expect(isWalletSignText("gram: history-backup v1\naccount: 0.0.1")).toBe(true);
    expect(isWalletSignText("tab\there")).toBe(false);
    expect(isWalletSignText("cr\rhere")).toBe(false);
    expect(isWalletSignText("nul\0here")).toBe(false);
    expect(isWalletSignText("a".repeat(WALLET_SIGN_MAX_BYTES))).toBe(true);
    expect(isWalletSignText("a".repeat(WALLET_SIGN_MAX_BYTES + 1))).toBe(false);
  });

  it("round-trips manage-devices and reset texts and rejects mutations", () => {
    const list = buildManageDevicesListText({
      account: "0.0.1234",
      nonce: "ab".repeat(16),
      expiresAt: "2027-01-02T00:00:00Z",
    });
    expect(parseManageDevicesListText(list)?.account).toBe("0.0.1234");
    expect(parseManageDevicesListText(list.replace("action: list", "action: revoke"))).toBeNull();

    const reset = buildDeviceResetText({
      account: "0.0.1234",
      deviceId: "0123456789abcdef",
      previousDevice: { kind: "none" },
      issuedAt: "2027-01-02T00:00:00Z",
      nonce: "cd".repeat(16),
    });
    expect(parseDeviceResetText(reset)?.previousDevice).toEqual({ kind: "none" });
    expect(parseDeviceResetText(reset.replace(DEVICE_RESET_LINE, "Gram: reset this device now"))).toBeNull();
  });
});

const DEVICE_RESET_LINE = "Gram: reset this device";
