---
name: verify-gram-payments-formal
description: Formally verify Gram HBAR payment ordering and safety with TLC. Use when a change touches sendHbar, retryPayment, pending payment storage, the resend dialog, wallet executeTransaction, or mirror confirmation.
---

# Verify Gram HBAR payments

This skill checks the HBAR payment flow from PRs #88, #94, #96, and #102. It does not cover wallet v2.

Use TLA+ and TLC. The questions are about event order: persist before the wallet prompt, one lock holder, resend only after confirm, and confirm only after the mirror. A small model of those steps answers them. TLC is the checker. Repo developers can run it with Java and the pinned jar.

A pass covers the model and the bounds below. It is not a proof of the whole app.

## When a change touches the verified code

Run the check if the diff touches any of these:

- `apps/web/src/lib/chat-service.ts` functions `sendHbar`, `sendHbarInternal`, `retryPayment`, `guardUncertainPayments`, `finalizeConfirmedPayment`, `resumePendingPaymentsInternal`, `noteOutgoingPaymentConfirmed`, `announcePaymentInternal`, or the `loadThread` payment branch
- `apps/web/src/lib/payment-pending.ts`
- `apps/web/src/lib/payment-lock.ts`
- `apps/web/src/lib/payment-verify.ts`
- `apps/web/src/lib/payment-confirm.ts`
- `apps/web/src/lib/payment-ids.ts`
- `apps/web/src/lib/hcs.ts` `buildFrozenHbarTransfer` or `paymentMatchesTransfer`
- `apps/web/src/adapters/wallet-connect.ts` `executeTransaction`
- `apps/web/src/components/PaymentResendDialog.tsx`
- `apps/web/src/pages/ChatsPage.tsx` `sendPay`, Retry, or the resend dialog wiring

If none of those changed, this skill does not apply.

## Properties

- **ChargeOnce.** One payment intent produces at most one Hedera SUCCESS among submitted transfers. Harm: the sender is charged twice.
- **NoDoubleMarkPaid.** `markPaymentConfirmed` records a tx id once, and one intent confirms at most one tx id. Harm: the chat shows one payment as paid twice, or two transfers as one paid intent.
- **ResendRequiresConfirm.** A second wallet prompt for the same intent happens only after the user accepts `PaymentResendDialog`, or after the earlier tx is failed or rejected. Cancel is the default. Harm: Gram sends again without an explicit confirm.
- **ConfirmedOnlyIfMirrorSuccess.** A payment is shown confirmed only when the mirror receipt is SUCCESS and matches the claim. Harm: an uncertain or orphan payment looks paid when the chain has not confirmed it.
- **PersistedTxIdBeforePrompt.** The frozen tx id is in `gram-pending-payments` before `executeTransaction`. Harm: a reload loses the id, and a retry freezes a second transfer.

## Run

From the repo root:

```sh
.cursor/skills/verify-gram-payments-formal/scripts/run.sh
```

The script downloads `tla2tools.jar` v1.8.0, checks SHA-256 `31fe0a81bb10c68f42b1a3fbfb9b3134122e866bfe6191869291b4d41a55191c`, runs `scripts/check-source.mjs`, checks the good model, and checks that each mutant still fails.

Java must be on `PATH`. The run takes a few seconds after the jar is cached in `.cursor/skills/verify-gram-payments-formal/.cache/`.

Read every TLC result with the pstack `/statechart` skill.

## Read a failure

1. If `check-source.mjs` fails, open the named file and function. If the code dropped or reordered a modeled guard, that is a bug unless the change was intended. If the code still has the guard under a new name, the source check is stale.
2. If TLC fails on the good model, replay the counterexample against the code, one action per step, using the names in `model/HbarPayment.tla`. If every step can happen, it is a bug. Report the steps in the code's words. Do not weaken the property or the model to make it pass. Do not edit product code unless asked.
3. If a step cannot happen in the code, the model is wrong. Fix the model from the code, then rerun.
4. If a mutant no longer fails, the check lost the ability to catch that break. Restore the mutant or the property.

A modeling error looks like a step the code cannot take, for example a second freeze while `listOpenPendingPayments` still returns the live row. A real bug looks like a step the code can take, for example `executeTransaction` before `persistPendingPayment`.

## Update the model after an intended change

1. Read the covered functions at the new commit.
2. Change `model/HbarPayment.tla` so each action is still one atomic code step, and each name still matches the code.
3. Change a property only when the promise changed on purpose. Cite the test, comment, or commit that says so.
4. Update `scripts/check-source.mjs` if a function moved or was renamed.
5. Rerun `scripts/run.sh`. Break the new code the way each property guards, confirm the check fails, then drop the break.
6. Move the sync commit in `coverage.md` forward only after the model matches the code at that commit.

Keep the verification in step with `/maintain-formal-verification-skill`.

## Bounds and assumptions

- Two tabs, `t1` and `t2`, same browser profile, shared `localStorage` and `navigator.locks`.
- At most two frozen tx ids.
- At most one reload.
- One orphan-window tick. After that tick, a missing tx cannot later become SUCCESS. That is the `PAYMENT_MIRROR_LAG_MS` assumption in `payment-ids.ts`.
- Wallet outcomes: approve, definitive reject, or lost response.
- Mirror outcomes: missing, SUCCESS, or failed.
- A definitive wallet reject means that tx cannot later succeed.
- Hedera treats a second submit of the same frozen tx id as one transaction.

## Not covered

- Two devices. Pending rows, generation, and the send lock live in one browser profile. A second device can freeze its own transfer.
- Mirror lag longer than `PAYMENT_MIRROR_LAG_MS`.
- HashPack internals, WalletConnect relay loss, and wallet v2.
- Amount, fee, and balance arithmetic beyond the modeled SUCCESS match.
- Recipient rendering except the rule that confirm requires `verifyPaymentClaim`.

## Coverage

See `coverage.md`. Sync commit: `da94e21c620931df1ff78bbe6c9beaa40c073431`.
