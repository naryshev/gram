# Mutant results

Each mutant is the good model with one `Mutant` constant changed. TLC 1.8.0 found a counterexample for the property that mutant is meant to break.

## promptBeforePersist breaks PersistedTxIdBeforePrompt

1. `sendHbar` starts on tab t1.
2. `withPaymentSendLock` is acquired.
3. `guardUncertainPayments` finds nothing to block.
4. `buildFrozenHbarTransfer` mints tx 1. The row is not persisted.
5. `executeTransaction` prompts the wallet for tx 1.

## resendAutoSubmit breaks ResendRequiresConfirm

1. Tab t1 freezes, persists, and prompts the wallet for tx 1.
2. The tab reloads. The pending row stays.
3. Time reaches the orphan window.
4. `guardUncertainPayments` treats tx 1 as unresolved and, in this mutant, sets `confirmResend` without a dialog.
5. Tab t1 freezes, persists, and prompts the wallet for tx 2.

## confirmWithoutMirror breaks ConfirmedOnlyIfMirrorSuccess

1. Tab t1 freezes, persists, and prompts the wallet for tx 1.
2. The wallet approves tx 1. The mirror still has no SUCCESS.
3. `finalizeConfirmedPayment` marks tx 1 confirmed.

## noLock breaks ChargeOnce

1. Tab t1 starts a send and skips the exclusive lock.
2. Tab t2 starts a send and also skips the lock.
3. Both tabs freeze distinct transactions, persist them, and prompt the wallet.
4. The mirror records SUCCESS for tx 1 and tx 2.

## skipIdempotentMark breaks NoDoubleMarkPaid

1. Tab t1 persists tx 1, then reloads.
2. Tab t1 and tab t2 both call `retryPayment` for tx 1.
3. The mirror records SUCCESS.
4. Both tabs run `finalizeConfirmedPayment`. Without the `markPaymentConfirmed` existing-id check, tx 1 is marked paid twice.
