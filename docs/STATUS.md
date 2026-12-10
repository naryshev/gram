# Status

## Crypto

Done:

- Monorepo skeleton and `@gram/protocol`, including the v0.3.1 review (inline-only directory envelopes, canonical key JSON, 22-char blob ids).
- Day-1 ts-mls spike: functional path, 500-leaf and 2,500-leaf benchmark. **GO.** See `docs/perf-500.md`.

Next:

- Chrome rerun of the 500-leaf budget. Production `CryptoEngine` is not started.

Blocked:

- Nothing on the protocol contract for the other streams, once PR #1 merges.

Questions:

- Welcome tree-by-reference proposal is in `docs/crypto-decisions.md` (Q10). Remaining protocol questions are on PR #1.
