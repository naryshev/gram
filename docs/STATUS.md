# Status

## Crypto

Done:

- Monorepo skeleton (pnpm workspaces, Turborepo, `@gram/*`, build / test / typecheck / lint).
- `@gram/protocol`: envelope codec, off-chain pointer, binding and revocation text, key-binding / key-revoke JSON bodies, Welcome framing, base64url. Unit tests and committed golden vectors. `packages/protocol/vectors/wallets/` is an empty directory with a README for Chain.

Next:

- ts-mls spike and the 500-account / 2,500-leaf benchmark. Not started.

Blocked:

- Nothing in this package. Chain, Client, and Backend can build on the skeleton after this lands.

Questions:

- Listed in the protocol PR under "Open questions for gram".
