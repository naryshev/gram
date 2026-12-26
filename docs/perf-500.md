# Scale benchmark — 500 accounts (Day-1 ts-mls spike)

**Verdict: GO.** Node and headless Chrome both meet every §8.6 row at 500 leaves and at 2,500 leaves, including the peak JS heap budget. No blob exceeds 8 MB. Appendix B is not indicated. A lower device cap is not indicated.

Carriage is `ratchetTreeExtension: false`: the tree is only in `WelcomeBody`. MLS Welcome sizes are 59,126 bytes at 500 leaves and 295,126 bytes at 2,500 leaves. The tree itself is about 137 KB and 684 KB, and at those sizes it is a 59-byte reference.

## Environment

|         |                                                                             |
| ------- | --------------------------------------------------------------------------- |
| Node    | v22.24.0 (spec target is 24; this VM’s default is 22)                       |
| Chrome  | 157.0.8103.50, headless, `--js-flags=--max-old-space-size=8192 --expose-gc` |
| OS      | linux x64, KVM                                                              |
| CPU     | Intel(R) Xeon(R) Processor, 4 cores, 1 thread per core                      |
| RAM     | 16 GB                                                                       |
| Suite   | `ts-mls` 2.0.0, `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519`              |
| Scripts | `packages/crypto/bench/group-scale.bench.ts`, `run-chrome.ts`               |
| When    | 2026-12-26                                                                  |

Encrypt/decrypt cells are the median of 5 sequential messages after the group exists. “Build commit” is `createCommit` of every other leaf in one shot. “Admin add-all” adds the local `processKeyPackage` time in front of that. Peak JS heap is the highest `heapUsed` / `usedJSHeapSize` sample during the run. Chrome samples every 10 ms. After the run the bench calls `gc()` when `--expose-gc` is set.

## CR-10 heap

The PR #2 Chrome note recorded 5.2 GB of `usedJSHeapSize` after a 2,500-leaf run. That figure did not reproduce.

On this rerun, with `ratchetTreeExtension: false`:

| Leaves | Heap before add-all commit | Heap after that commit | Peak during the run | After `gc()` |   Budget |      |
| -----: | -------------------------: | ---------------------: | ------------------: | -----------: | -------: | ---- |
|    500 |                     9.0 MB |                27.8 MB |             27.8 MB |      16.9 MB | ≤ 512 MB | PASS |
|  2,500 |                    28.1 MB |                59.9 MB |             59.9 MB |      39.3 MB | ≤ 1.5 GB | PASS |

The same 2,500-leaf Chrome case without `--expose-gc` peaked at 112 MB. Node peak during the 2,500-leaf commit was 117 MB, and live heap after `gc()` was 21 MB.

The earlier 5.2 GB reading was `usedJSHeapSize` after a run that launched Chrome with an 8 GB old-space cap and never forced collection. V8 kept commit garbage. Live group state is the serialized MLS state row (173 KB / 965 KB), not gigabytes. No per-account device-cap proposal is needed for the heap budget.

## 500 accounts × 1 device (500 leaves)

| Operation                                  |                  Budget |                          Node |                        Chrome |      |
| ------------------------------------------ | ----------------------: | ----------------------------: | ----------------------------: | ---- |
| Build a commit adding all members          |                   ≤ 5 s | 0.53 s (admin add-all 0.78 s) | 0.35 s (admin add-all 0.44 s) | PASS |
| Process that commit (existing member)      |                   ≤ 3 s |                        0.25 s |                        0.16 s | PASS |
| Join from Welcome, including tree parse    |                   ≤ 5 s |                        0.12 s |                       0.069 s | PASS |
| Encrypt one application message            |                 ≤ 50 ms |                       0.86 ms |                        1.4 ms | PASS |
| Decrypt one application message            |                 ≤ 50 ms |                        1.5 ms |                        2.7 ms | PASS |
| Serialized MLS state                       |                  ≤ 5 MB |                        173 KB |                        173 KB | PASS |
| Peak JS heap                               |                ≤ 512 MB |                         25 MB |                         28 MB | PASS |
| MLS control blob (commit / Welcome / tree) | ≤ 1 MB target, 8 MB cap |       191 KB / 59 KB / 137 KB |       191 KB / 59 KB / 137 KB | PASS |

Group create itself is 3 ms. A later self-update commit is 0.17 s and 42 KB. Removing 1 account (1 leaf) is 0.16 s and 42 KB. Adding 100 accounts to an existing 400-account group: commit 0.12 s, process 0.054 s, commit 39 KB, Welcome 12 KB.

Commit and Welcome are both over 6,144 B, so they take `OFFCHAIN_BODY` with `purpose: "mls"`. The pointer round-trips through `@gram/protocol` (`sha256` matches, `size` matches). Neither exceeds 8 MB. The application ciphertext is 350 B, inline.

After `gc()`, Node heap is 14 MB and RSS is 162 MB.

## 500 accounts × 5 devices (2,500 leaves)

| Operation                                  |     Budget |                        Node |                      Chrome |      |
| ------------------------------------------ | ---------: | --------------------------: | --------------------------: | ---- |
| Build a commit adding all members          |     ≤ 20 s | 3.4 s (admin add-all 4.5 s) | 1.8 s (admin add-all 2.2 s) | PASS |
| Process that commit (existing member)      |     ≤ 10 s |                       1.8 s |                      0.89 s | PASS |
| Join from Welcome, including tree parse    |     ≤ 15 s |                      0.79 s |                      0.33 s | PASS |
| Encrypt one application message            |   ≤ 100 ms |                      1.7 ms |                      2.8 ms | PASS |
| Decrypt one application message            |   ≤ 100 ms |                      3.6 ms |                      7.2 ms | PASS |
| Serialized MLS state                       |    ≤ 25 MB |                      965 KB |                      965 KB | PASS |
| Peak JS heap                               |   ≤ 1.5 GB |                      138 MB |                       60 MB | PASS |
| MLS control blob (commit / Welcome / tree) | ≤ 8 MB cap |    955 KB / 295 KB / 684 KB |    956 KB / 295 KB / 684 KB | PASS |

Self-update is 0.87 s and 206 KB. Removing one account removes 5 leaves in 0.89 s (205 KB). Handshake messages are private (`mls_private_message`). Key-package generation for 2,500 leaves is 2.4 s and is not part of the commit budget.

After `gc()`, Node’s live heap is 31 MB. RSS stays about 370 MB because the allocator does not return every temporary page. Chrome’s `usedJSHeapSize` after `gc()` is 39 MB.

## Caps

| Item                                              | 6,144 B inline                             | 8 MB `mls` cap |
| ------------------------------------------------- | ------------------------------------------ | -------------- |
| Key package (~375 B)                              | fits one chunk; stored off-chain by design | —              |
| App ciphertext (350 B) at 500 and 2,500 leaves    | inline                                     | —              |
| Commit, 500 leaves (191 KB)                       | off-chain                                  | inside cap     |
| Welcome, 500 leaves (59 KB, tree by reference)    | off-chain                                  | inside cap     |
| Commit, 2,500 leaves (955 KB)                     | off-chain                                  | inside cap     |
| Welcome, 2,500 leaves (295 KB, tree by reference) | off-chain                                  | inside cap     |

## Appendix B

Not required. HMS-Lite would replace this path only if (a) or (b) failed, or the 500-leaf budget failed, or a control blob exceeded 8 MB. None of those happened in Node or in Chrome. The Chrome 2,500-leaf commit is 1.8 s against 20 s. The Node figure is 3.4 s against 20 s. Peak heap at 2,500 leaves is 60 MB in Chrome against 1.5 GB.
