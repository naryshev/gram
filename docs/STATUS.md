# Status

## Crypto

Done:

- Monorepo skeleton and `@gram/protocol`, rebased onto spec v0.3.3 (`92a0f4d`). PR #1 head `82aebc0`.
- Day-1 ts-mls spike: functional path, Node and Chrome 500-leaf and 2,500-leaf benchmarks. **GO.** See `docs/perf-500.md`.
- Q10 ratchet-tree classification, KeyStore-wrapped state, and `(account, device-id)` binding.

Next:

- Production `CryptoEngine`.

Blocked:

- Nothing on the protocol contract for the other streams, once PR #1 merges.

## Client

Done:

- CL-1 scaffold in `apps/web`: React + Vite + TypeScript, §14.3.1 theme, routing, Beta banner.
- Native `0.0.x` validation, demo `TestWallet` / `FakeLedger` adapter boundary, and display-only wallet profile metadata for HashPack, Kabila, and other wallets.

Next:

- CL-2 live WalletConnect once Chain lands `packages/chain`.

Blocked:

- Live HashPack / Kabila / Blade connect waits on Chain's `WalletConnector`.
