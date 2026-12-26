# Measured MLS sizes (Day-1 spike)

`ts-mls` 2.0.0, suite 1, Node v22.24.0. Welcome figures below are the MLS Welcome with `ratchetTreeExtension: false`. The tree is carried once, in `WelcomeBody.ratchetTree` (inline for small groups, a 59-byte reference once the welcome body would exceed 6,144 bytes). An earlier table folded the tree into the Welcome (`ratchetTreeExtension: true`); those Welcome numbers were about the Welcome plus the tree. A 2-leaf tree in the committed vector is 549 bytes; a fresh run measured 547 bytes. KeyPackage lifetime moves that length.

| Item                                       |         Measured | Inline (≤ 1,024 B / ≤ 6,144 B)      |
| ------------------------------------------ | ---------------: | ----------------------------------- |
| KeyPackage (suite 1)                       |            375 B | one chunk; still stored off-chain   |
| App message, short JSON plaintext          | 350 B ciphertext | one chunk, at 2 and at 2,500 leaves |
| Commit Add, 2 leaves                       |            570 B | one chunk                           |
| Welcome, 2 leaves (tree separate, 547 B)   |            360 B | welcome body still one chunk        |
| Commit Add, 8 leaves                       |          2,868 B | 3 chunks, still inline              |
| Welcome, 8 leaves (tree separate, 2,181 B) |          1,068 B | welcome body still inline           |
| Commit adding 500 leaves                   |        190,911 B | off-chain `mls` blob                |
| Welcome, 500 leaves (tree by reference)    |         59,126 B | off-chain; tree is not inside it    |
| Commit adding 2,500 leaves                 |        957,350 B | off-chain `mls` blob                |
| Welcome, 2,500 leaves (tree by reference)  |        295,126 B | off-chain; tree is not inside it    |
| Self-update commit, 500 leaves             |         41,720 B | off-chain                           |
| Self-update commit, 2,500 leaves           |        205,827 B | off-chain                           |
| Remove 1 account, 500 leaves (1 leaf)      |         41,610 B | off-chain                           |
| Remove 1 account, 2,500 leaves (5 leaves)  |        205,452 B | off-chain                           |
| Serialized client state, 500 / 2,500       |  173 KB / 942 KB | under the 5 MB / 25 MB budgets      |

The §6.4 estimates (KeyPackage 300–450 B, 500-leaf Welcome 60–150 KB, 2,500-leaf tree 0.3–0.8 MB) match these measurements. The 500-leaf commit estimate of 0.2–1.2 MB is high versus the measured 184 KB; the message is still too big to inline.

Handshake commits in this run are private messages. ts-mls can emit a public commit; gram rejects it.

Minified browser bundle of `@gram/crypto` plus `ts-mls` (esbuild): 157,274 bytes, gzip 43,610.
