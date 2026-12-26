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
