import { decodeBase64Url, encodeBase64Url } from "@gram/protocol";
import { parseAccountId } from "./account.js";

export interface DirectoryAnnounce {
  v: 1;
  account: string;
  inbox: string;
  deviceId: string;
  keyPackage: string;
}

export function encodeAnnounce(announce: DirectoryAnnounce): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(announce));
}

export function parseAnnounce(bytes: Uint8Array): DirectoryAnnounce | null {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes)) as Partial<DirectoryAnnounce>;
    if (value.v !== 1) return null;
    const account = parseAccountId(value.account ?? "");
    const inbox = parseAccountId(value.inbox ?? "");
    if (!account.ok || !inbox.ok) return null;
    if (typeof value.deviceId !== "string" || !/^[0-9a-f]{16}$/.test(value.deviceId)) return null;
    if (typeof value.keyPackage !== "string" || decodeBase64Url(value.keyPackage) === null) return null;
    return {
      v: 1,
      account: account.accountId,
      inbox: inbox.accountId,
      deviceId: value.deviceId,
      keyPackage: value.keyPackage,
    };
  } catch {
    return null;
  }
}

export function keyPackageToB64url(bytes: Uint8Array): string {
  return encodeBase64Url(bytes);
}

export function keyPackageFromB64url(value: string): Uint8Array | null {
  return decodeBase64Url(value);
}
