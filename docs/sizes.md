# Measured MLS sizes (Day-1 spike)

`ts-mls` 2.0.0, suite 1, Node v22.24.0. Figures replace the §6.4 estimates. Welcome sizes include the ratchet tree (`ratchetTreeExtension: true`).

| Item                                      |                   Measured | Inline (≤ 1,024 B / ≤ 6,144 B)      |
| ----------------------------------------- | -------------------------: | ----------------------------------- |
| KeyPackage (suite 1)                      |                      375 B | one chunk; still stored off-chain   |
| App message, short JSON plaintext         |           350 B ciphertext | one chunk, at 2 and at 2,500 leaves |
| Commit Add, 2 leaves                      |                      570 B | one chunk                           |
| Welcome + tree, 2 leaves                  |         902 B (tree 537 B) | one chunk                           |
| Commit Add, 8 leaves                      |                    2,822 B | 3 chunks, still inline              |
| Welcome + tree, 8 leaves                  |     3,244 B (tree 2,171 B) | 4 chunks, still inline              |
| Commit adding 500 leaves                  |                  188,638 B | off-chain `mls` blob                |
| Welcome + tree, 500 leaves                | 195,952 B (tree 136,815 B) | off-chain `mls` blob                |
| Commit adding 2,500 leaves                |                  944,169 B | off-chain `mls` blob                |
| Welcome + tree, 2,500 leaves              | 979,479 B (tree 684,342 B) | off-chain `mls` blob                |
| Self-update commit, 500 leaves            |                   41,720 B | off-chain                           |
| Self-update commit, 2,500 leaves          |                  205,827 B | off-chain                           |
| Remove 1 account, 500 leaves (1 leaf)     |                   41,610 B | off-chain                           |
| Remove 1 account, 2,500 leaves (5 leaves) |                  205,452 B | off-chain                           |
| Serialized client state, 500 / 2,500      |            173 KB / 942 KB | under the 5 MB / 25 MB budgets      |

The §6.4 estimates (KeyPackage 300–450 B, 500-leaf Welcome 60–150 KB, 2,500-leaf tree 0.3–0.8 MB) match these measurements. The 500-leaf commit estimate of 0.2–1.2 MB is high versus the measured 184 KB; the message is still too big to inline.

Handshake commits in this run are private messages. ts-mls can emit a public commit; gram rejects it.

Minified browser bundle of `@gram/crypto` plus `ts-mls` (esbuild): 157,274 bytes, gzip 43,610.
