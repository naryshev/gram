# Scale benchmark — 500 accounts (Day-1 ts-mls spike)

**Verdict: GO.** Node and headless Chrome both meet every §8.6 row at 500 leaves and at 2,500 leaves. No blob exceeds 8 MB. Appendix B is not indicated.

The tightest Chrome ratio is building a commit at 2,500 leaves: 7.0 s against a 20 s budget. That is not close to a miss. Processing that commit is 0.54 s against 10 s. The same commit in Node was 9.3 s. After the Chrome 2,500-leaf run the tab’s JS heap was 5.2 GB. That is large for a browser tab and is not a §8.6 row.

## Environment

|         |                                                                 |
| ------- | --------------------------------------------------------------- |
| Node    | v22.24.0 (spec target is 24; this VM’s default is 22)           |
| Chrome  | 157.0.8103.50, headless, `--js-flags=--max-old-space-size=8192` |
| OS      | linux x64, KVM                                                  |
| CPU     | Intel(R) Xeon(R) Processor, 4 cores, 1 thread per core          |
| RAM     | 16 GB                                                           |
| Suite   | `ts-mls` 2.0.0, `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`  |
| Scripts | `packages/crypto/bench/group-scale.bench.ts`, `run-chrome.ts`   |
| When    | 2026-12-10                                                      |

Encrypt/decrypt cells are the median of 5 sequential messages after the group exists. “Build commit” is `createCommit` of every other leaf in one shot. “Admin add-all” adds the local `processKeyPackage` time in front of that. The timings below were measured with the ratchet tree inside the MLS Welcome. Carriage is now `ratchetTreeExtension: false`: the tree is only in `WelcomeBody`. Remeasured MLS Welcome sizes are 59,126 bytes at 500 leaves and 295,126 bytes at 2,500 leaves (they were 191 KB and 957 KB when the tree was embedded). The tree itself is 136,835 bytes and 686,398 bytes, and at those sizes it is a 59-byte reference, not a second copy.

## 500 accounts × 1 device (500 leaves)

| Operation                                  |                  Budget |                          Node |                        Chrome |      |
| ------------------------------------------ | ----------------------: | ----------------------------: | ----------------------------: | ---- |
| Build a commit adding all members          |                   ≤ 5 s | 0.60 s (admin add-all 0.79 s) | 0.36 s (admin add-all 0.42 s) | PASS |
| Process that commit (existing member)      |                   ≤ 3 s |                        0.20 s |                        0.11 s | PASS |
| Join from Welcome, including tree parse    |                   ≤ 5 s |                        0.12 s |                       0.052 s | PASS |
| Encrypt one application message            |                 ≤ 50 ms |                       0.67 ms |                       0.20 ms | PASS |
| Decrypt one application message            |                 ≤ 50 ms |                       0.64 ms |                       0.30 ms | PASS |
| Serialized MLS state                       |                  ≤ 5 MB |                        173 KB |                        169 KB | PASS |
| MLS control blob (commit / Welcome / tree) | ≤ 1 MB target, 8 MB cap |       184 KB / 58 KB / 134 KB |       184 KB / 58 KB / 134 KB | PASS |

Group create itself is 3 ms. A later self-update commit is 0.14 s and 41 KB. Removing 1 account (1 leaf) is 0.13 s and 41 KB. Adding 100 accounts to an existing 400-account group: commit 0.077 s, process 0.046 s, commit 37 KB, Welcome 12 KB.

Commit and Welcome are both over 6,144 B, so they take `OFFCHAIN_BODY` with `purpose: "mls"`. The pointer round-trips through `@gram/protocol` (`sha256` matches, `size` matches). Neither exceeds 8 MB. The application ciphertext is 350 B, inline.

After `gc()`, heap is 15 MB and RSS is 232 MB.

## 500 accounts × 5 devices (2,500 leaves)

| Operation                                  |     Budget |                         Node |                      Chrome |      |
| ------------------------------------------ | ---------: | ---------------------------: | --------------------------: | ---- |
| Build a commit adding all members          |     ≤ 20 s | 9.3 s (admin add-all 10.1 s) | 7.0 s (admin add-all 7.4 s) | PASS |
| Process that commit (existing member)      |     ≤ 10 s |                        1.4 s |                      0.54 s | PASS |
| Join from Welcome, including tree parse    |     ≤ 15 s |                       0.55 s |                      0.21 s | PASS |
| Encrypt one application message            |   ≤ 100 ms |                      0.54 ms |                     0.20 ms | PASS |
| Decrypt one application message            |   ≤ 100 ms |                      0.56 ms |                     0.30 ms | PASS |
| Serialized MLS state                       |    ≤ 25 MB |                       942 KB |                      941 KB | PASS |
| MLS control blob (commit / Welcome / tree) | ≤ 8 MB cap |     922 KB / 288 KB / 670 KB |    922 KB / 288 KB / 670 KB | PASS |

Self-update is 0.61 s and 201 KB. Removing one account removes 5 leaves in 0.65 s (201 KB). Handshake messages are private (`mls_private_message`). Key-package generation for 2,500 leaves is 1.6 s and is not part of the commit budget.

After `gc()`, Node’s live heap is 35 MB and external buffers are 16 MB. RSS stays about 2.5 GB because the allocator does not return the commit’s temporary pages. Chrome’s `usedJSHeapSize` after the same case is 5.2 GB. Neither figure is the serialized-state budget. Neither misses a §8.6 row.

## Caps

| Item                                              | 6,144 B inline                             | 8 MB `mls` cap |
| ------------------------------------------------- | ------------------------------------------ | -------------- |
| Key package (375 B)                               | fits one chunk; stored off-chain by design | —              |
| App ciphertext (350 B) at 500 and 2,500 leaves    | inline                                     | —              |
| Commit, 500 leaves (184 KB)                       | off-chain                                  | inside cap     |
| Welcome, 500 leaves (59 KB, tree by reference)    | off-chain                                  | inside cap     |
| Commit, 2,500 leaves (922 KB)                     | off-chain                                  | inside cap     |
| Welcome, 2,500 leaves (288 KB, tree by reference) | off-chain                                  | inside cap     |

## Appendix B

Not required. HMS-Lite would replace this path only if (a) or (b) failed, or the 500-leaf budget failed, or a control blob exceeded 8 MB. None of those happened in Node or in Chrome. A 2,500-leaf miss would have been the §8.5 device-cap fallback (fewer devices in large groups), not a protocol switch. The Chrome 2,500-leaf commit is 7.0 s against 20 s. The Node figure is 9.3 s against 20 s.
