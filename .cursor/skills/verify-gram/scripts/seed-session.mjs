#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { webcrypto } from "node:crypto";

const apiUrl = process.argv[2];
const seedFile = process.argv[3];
if (!apiUrl || !seedFile) {
  console.error("usage: seed-session.mjs <apiUrl> <seedFile>");
  process.exit(1);
}

function toHex(bytes) {
  return Buffer.from(bytes).toString("hex");
}

async function makeWallet(accountId) {
  const pair = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const secret = new Uint8Array(await webcrypto.subtle.exportKey("pkcs8", pair.privateKey));
  // PKCS8 Ed25519 seed is the last 32 bytes.
  const secretKeyHex = toHex(secret.slice(-32));
  const publicKey = new Uint8Array(await webcrypto.subtle.exportKey("raw", pair.publicKey));
  const keyHex = toHex(publicKey);
  const response = await fetch(`${apiUrl.replace(/\/$/, "")}/v1/verify/account-keys`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account: accountId, keyHex }),
  });
  if (!response.ok) {
    throw new Error(`failed to seed ${accountId}: ${response.status} ${await response.text()}`);
  }
  return { accountId, secretKeyHex, keyHex };
}

const alice = await makeWallet("0.0.910001");
const bob = await makeWallet("0.0.910002");
writeFileSync(
  seedFile,
  JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      alice,
      bob,
    },
    null,
    2,
  ),
);
console.log(`alice ${alice.accountId}`);
console.log(`bob   ${bob.accountId}`);
