import {
  MirrorHttpError,
  type MirrorAccount,
  type MirrorFetcher,
  type MirrorNft,
  type MirrorTransaction,
} from "../src/explore/mirror.js";

export class MemoryMirrorFetcher implements MirrorFetcher {
  readonly accounts = new Map<string, MirrorAccount>();
  readonly nfts = new Map<string, MirrorNft[]>();
  listed: MirrorAccount[] = [];
  transactions: MirrorTransaction[] = [];
  failStatus: number | null = null;
  hangUntilAbort = false;
  readonly calls = {
    getAccount: 0,
    getAccountNfts: 0,
    listAccounts: 0,
    listRecentTransactions: 0,
  };

  seed(account: MirrorAccount, nfts: MirrorNft[] = []): void {
    this.accounts.set(account.account, account);
    this.nfts.set(account.account, nfts);
  }

  async getAccount(account: string, signal?: AbortSignal): Promise<MirrorAccount | null> {
    this.calls.getAccount += 1;
    await this.guard(signal);
    return this.accounts.get(account) ?? null;
  }

  async getAccountNfts(
    account: string,
    _limit: number,
    signal?: AbortSignal,
  ): Promise<MirrorNft[]> {
    this.calls.getAccountNfts += 1;
    await this.guard(signal);
    return this.nfts.get(account) ?? [];
  }

  async listAccounts(
    _options: { limit: number; order?: "asc" | "desc" },
    signal?: AbortSignal,
  ): Promise<MirrorAccount[]> {
    this.calls.listAccounts += 1;
    await this.guard(signal);
    return this.listed;
  }

  async listRecentTransactions(
    _options: { limit: number },
    signal?: AbortSignal,
  ): Promise<MirrorTransaction[]> {
    this.calls.listRecentTransactions += 1;
    await this.guard(signal);
    return this.transactions;
  }

  private async guard(signal?: AbortSignal): Promise<void> {
    if (this.hangUntilAbort) {
      await new Promise<never>((_, reject) => {
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (this.failStatus) {
      throw new MirrorHttpError(this.failStatus, `mirror request failed with HTTP ${this.failStatus}`);
    }
  }
}

export function fixtureAccount(
  account: string,
  overrides: Partial<MirrorAccount> = {},
): MirrorAccount {
  return {
    account,
    deleted: false,
    isContract: false,
    balanceTinybar: "1000",
    lastActiveAt: new Date("2026-12-01T00:00:00.000Z"),
    alias: null,
    ...overrides,
  };
}
