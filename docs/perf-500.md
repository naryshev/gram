# Scale benchmark — 500 accounts (Day-1 ts-mls spike)

**Verdict: GO.**

(a) client-state encode/decode works, (b) `authService` can reject a credential that is not an active gram device, and the 500-leaf case meets every §8.6 row. The 2,500-leaf case also meets its rows. No blob exceeds 8 MB. Appendix B is not indicated.

Chrome was not measured. §8.6 says browser numbers are the ones that count. On this host the tightest 500-leaf ratio is commit creation, 0.60 s versus a 5 s budget (about 8×). A browser rerun is still required before calling the week’s scale work done; it is not a reason to switch protocols on these numbers.

## Environment

|        |                                                                |
| ------ | -------------------------------------------------------------- |
| Node   | v22.24.0 (spec target is 24; this VM’s default is 22)          |
| OS     | linux x64, KVM                                                 |
| CPU    | Intel(R) Xeon(R) Processor, 4 cores, 1 thread per core         |
| RAM    | 16 GB                                                          |
| Suite  | `ts-mls` 2.0.0, `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` |
| Script | `packages/crypto/bench/group-scale.bench.ts`                   |
| When   | 2026-12-10                                                     |

Encrypt/decrypt cells are the median of 5 sequential messages after the group exists. “Build commit” is `createCommit` of every other leaf in one shot. “Admin add-all” adds the local `processKeyPackage` time in front of that. Join parses the ratchet tree out of the Welcome (`ratchetTreeExtension: true`) and does not receive a pre-built tree object.

## 500 accounts × 1 device (500 leaves)

| Operation                                  |                  Budget |                      Measured |      |
| ------------------------------------------ | ----------------------: | ----------------------------: | ---- |
| Build a commit adding all members          |                   ≤ 5 s | 0.60 s (admin add-all 0.79 s) | PASS |
| Process that commit (existing member)      |                   ≤ 3 s |                        0.20 s | PASS |
| Join from Welcome, including tree parse    |                   ≤ 5 s |                        0.12 s | PASS |
| Encrypt one application message            |                 ≤ 50 ms |                       0.67 ms | PASS |
| Decrypt one application message            |                 ≤ 50 ms |                       0.64 ms | PASS |
| Serialized MLS state                       |                  ≤ 5 MB |                        173 KB | PASS |
| MLS control blob (commit / Welcome / tree) | ≤ 1 MB target, 8 MB cap |      184 KB / 191 KB / 134 KB | PASS |

Group create itself is 3 ms. A later self-update commit is 0.14 s and 41 KB. Removing 1 account (1 leaf) is 0.13 s and 41 KB. Adding 100 accounts to an existing 400-account group: commit 0.077 s, process 0.046 s, commit 37 KB, Welcome 12 KB.

Commit and Welcome are both over 6,144 B, so they take `OFFCHAIN_BODY` with `purpose: "mls"`. The pointer round-trips through `@gram/protocol` (`sha256` matches, `size` matches). Neither exceeds 8 MB. The application ciphertext is 350 B, inline.

After `gc()`, heap is 15 MB and RSS is 232 MB.

## 500 accounts × 5 devices (2,500 leaves)

| Operation                                  |     Budget |                     Measured |      |
| ------------------------------------------ | ---------: | ---------------------------: | ---- |
| Build a commit adding all members          |     ≤ 20 s | 9.3 s (admin add-all 10.1 s) | PASS |
| Process that commit (existing member)      |     ≤ 10 s |                        1.4 s | PASS |
| Join from Welcome, including tree parse    |     ≤ 15 s |                       0.55 s | PASS |
| Encrypt one application message            |   ≤ 100 ms |                      0.54 ms | PASS |
| Decrypt one application message            |   ≤ 100 ms |                      0.56 ms | PASS |
| Serialized MLS state                       |    ≤ 25 MB |                       942 KB | PASS |
| MLS control blob (commit / Welcome / tree) | ≤ 8 MB cap |     922 KB / 957 KB / 668 KB | PASS |

Self-update is 0.61 s and 201 KB. Removing one account removes 5 leaves in 0.65 s (201 KB). Handshake messages are private (`mls_private_message`). Key-package generation for 2,500 leaves is 1.6 s and is not part of the commit budget.

After `gc()`, live heap is 35 MB and external buffers are 16 MB. RSS stays about 2.5 GB because the allocator does not return the commit’s temporary pages. That is not the serialized-state budget. It is large enough to watch on a browser tab; it does not miss a §8.6 row.

## Caps

| Item                                           | 6,144 B inline                             | 8 MB `mls` cap |
| ---------------------------------------------- | ------------------------------------------ | -------------- |
| Key package (375 B)                            | fits one chunk; stored off-chain by design | —              |
| App ciphertext (350 B) at 500 and 2,500 leaves | inline                                     | —              |
| Commit, 500 leaves (184 KB)                    | off-chain                                  | inside cap     |
| Welcome+tree, 500 leaves (191 KB)              | off-chain                                  | inside cap     |
| Commit, 2,500 leaves (922 KB)                  | off-chain                                  | inside cap     |
| Welcome+tree, 2,500 leaves (957 KB)            | off-chain                                  | inside cap     |

## Appendix B

Not required. HMS-Lite would replace this path only if (a) or (b) failed, or the 500-leaf budget failed, or a control blob exceeded 8 MB. None of those happened. A 2,500-leaf miss would have been the §8.5 device-cap fallback (fewer devices in large groups), not a protocol switch. The 2,500-leaf commit is 9.3 s against 20 s.
