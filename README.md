<div align="center">
  <p><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/gram-wordmark-dark.png"><img src="docs/assets/gram-wordmark-light.png" alt="Gram" width="300"></picture></p>
  <p><img src="docs/assets/gram-hero.png" alt="Two Gram wallets hanging from a telegraph wire at sunset, with a note reading Lunch was great and a 25 HBAR payment" width="100%"></p>
  <p><strong>Chat from one Hedera wallet to another</strong></p>
  <p>Gram turns your wallet into your chat handle: message any Hedera account and send HBAR in the same thread.</p>
  <p><a href="https://usegram.app">usegram.app</a> · <a href="https://app.usegram.app">app.usegram.app</a></p>
</div>

# gram

End-to-end encrypted wallet-to-wallet and group messaging on Hedera.

[docs/SPEC.md](docs/SPEC.md)

Beta — unaudited. Don't use for sensitive information.

## Workspace

pnpm workspaces and Turborepo. Packages live in `packages/*`, apps in `apps/*`, npm scope `@gram/*`.

```sh
pnpm install
pnpm turbo build test typecheck
pnpm turbo lint
```

`@gram/protocol` is the wire contract (envelope codec and types). Other packages depend on it; it depends on nothing else in the repo. Node 24 (see `.nvmrc`). The codec itself is isomorphic and also runs on Node 22.
