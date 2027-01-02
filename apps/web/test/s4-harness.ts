// S4 probe harness: multi-device MLS join edge cases on PR #114.
import { afterEach, vi } from "vitest";
import { memoryKeyStore, type KeyStore } from "@gram/crypto";
import { encodeBase64Url, decodeBase64Url, decodeEnvelope } from "@gram/protocol";
import { createMemorySession } from "../src/adapters/hedera-session.js";
import { createChatService } from "../src/lib/chat-service.js";
import type { MirrorClient } from "../src/lib/mirror.js";
import { apiChatOptions, createFakeV1 } from "./fake-v1.js";

type Bag = Record<string, string>;
function dump(): Bag {
  const out: Bag = {};
  for (let i = 0; i < localStorage.length; i += 1) {
    const k = localStorage.key(i)!;
    out[k] = localStorage.getItem(k)!;
  }
  return out;
}
function load(b: Bag) {
  localStorage.clear();
  for (const [k, v] of Object.entries(b)) localStorage.setItem(k, v);
}

export function storeFactory(): (name: string) => KeyStore {
  const stores = new Map<string, KeyStore>();
  return (name) => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = memoryKeyStore();
    stores.set(name, created);
    return created;
  };
}

export class Dev {
  bag: Bag = {};
  chat: ReturnType<typeof createChatService>;
  constructor(chat: ReturnType<typeof createChatService>) {
    this.chat = chat;
  }
}

export const bags = { current: null as Dev | null };
export async function on<T>(d: Dev, fn: () => Promise<T>): Promise<T> {
  if (bags.current && bags.current !== d) bags.current.bag = dump();
  if (bags.current !== d) load(d.bag);
  bags.current = d;
  try {
    return await fn();
  } finally {
    d.bag = dump();
  }
}

export async function harness(accounts: string[]) {
  await import("../src/polyfills.js");
  const { PrivateKey } = await import("@hiero-ledger/sdk");
  const keys: Record<string, string> = {};
  const wallets: Record<string, ReturnType<typeof createMemorySession>> = {};
  for (const a of accounts) {
    const key = PrivateKey.generateED25519();
    keys[a] = key.publicKey.toStringRaw();
    wallets[a] = createMemorySession({
      accountId: a,
      async signMessage(message: string) {
        const sig = key.sign(new TextEncoder().encode(`\x19Hedera Signed Message:\n${message.length}${message}`));
        return { signatureMapB64url: encodeBase64Url(sig) };
      },
      async executeTransaction() {
        return { transactionId: `${a}@1700000000.000000001` };
      },
    });
  }
  const v1 = createFakeV1({ enableConversationsList: true });
  const mirror: MirrorClient = {
    async getAccount(accountId) {
      const keyHex = keys[accountId];
      if (!keyHex) return null;
      return { accountId, tinybars: 500_000_000n, hbar: "5", keyType: "ED25519", keyHex };
    },
    async getMessages() {
      return [];
    },
    async getTransaction() {
      return null;
    },
  };
  const stores = new Map<Dev, (name: string) => KeyStore>();
  const mk = (fetchImpl?: typeof fetch) => {
    const st = storeFactory();
    const d = new Dev(createChatService(mirror, "0.0.77", st, undefined, { ...apiChatOptions(v1), ...(fetchImpl ? { fetch: fetchImpl } : {}) }));
    stores.set(d, st);
    return d;
  };
  const reload = async (d: Dev, account: string) => {
    await on(d, async () => {
      d.chat = createChatService(mirror, "0.0.77", stores.get(d)!, undefined, apiChatOptions(v1));
      await d.chat.ensureReady(wallets[account]!);
    });
  };
  return { v1, mirror, wallets, mk, reload };
}

export async function linkNew(d: Dev, wallet: ReturnType<typeof createMemorySession>) {
  // fresh browser: empty storage
  if (bags.current) bags.current.bag = dump();
  localStorage.clear();
  sessionStorage.clear();
  bags.current = d;
  d.bag = {};
  await d.chat.ensureReady(wallet, { explicitDeviceLink: true });
  d.bag = dump();
}

export const texts = (ms: Array<{ text?: string }>) => ms.map((m) => m.text);

export function kindOf(body: { envelope?: string } | null | undefined): number | null {
  const bytes = body?.envelope ? decodeBase64Url(body.envelope) : null;
  const env = bytes ? decodeEnvelope(bytes) : null;
  return env?.kind ?? null;
}

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  bags.current = null;
  vi.useRealTimers();
});
