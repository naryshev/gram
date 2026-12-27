import type { AccountKey } from "@gram/ledger";

interface MirrorAccountResponse {
  key?: { _type?: string; key?: string } | null;
}

export async function fetchMirrorAccountKey(mirrorUrl: string, account: string): Promise<AccountKey> {
  const url = `${mirrorUrl.replace(/\/$/, "")}/accounts/${encodeURIComponent(account)}`;
  const response = await fetch(url);
  if (response.status === 404) return { type: "UNSUPPORTED" };
  if (!response.ok) {
    throw new Error(`mirror account lookup failed with HTTP ${response.status}`);
  }
  const body = (await response.json()) as MirrorAccountResponse;
  const type = body.key?._type;
  const keyHex = body.key?.key;
  if ((type === "ED25519" || type === "ECDSA_SECP256K1") && typeof keyHex === "string") {
    return { type, keyHex };
  }
  return { type: "UNSUPPORTED" };
}
