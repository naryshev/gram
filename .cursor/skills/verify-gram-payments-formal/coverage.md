# Coverage record

Sync commit: `da94e21c620931df1ff78bbe6c9beaa40c073431`

Move this SHA forward only after you confirm that `model/HbarPayment.tla` still describes the functions below at the new commit.

| Property | Code |
| --- | --- |
| ChargeOnce | `apps/web/src/lib/chat-service.ts` `sendHbarInternal`, `guardUncertainPayments`, `retryPayment`; `apps/web/src/lib/payment-lock.ts` `withPaymentSendLock`; `apps/web/src/lib/payment-pending.ts` `listOpenPendingPayments`, `saveReplacementPayment` |
| NoDoubleMarkPaid | `apps/web/src/lib/payment-pending.ts` `markPaymentConfirmed`; `apps/web/src/lib/chat-service.ts` `noteOutgoingPaymentConfirmed`, `finalizeConfirmedPayment` |
| ResendRequiresConfirm | `apps/web/src/lib/chat-service.ts` `guardUncertainPayments`, `sendHbarInternal`, `retryPayment`; `apps/web/src/pages/ChatsPage.tsx` `sendPay` and Retry; `apps/web/src/components/PaymentResendDialog.tsx` |
| ConfirmedOnlyIfMirrorSuccess | `apps/web/src/lib/payment-verify.ts` `verifyPaymentClaim`; `apps/web/src/lib/hcs.ts` `paymentMatchesTransfer`; `apps/web/src/lib/payment-confirm.ts` `pollPaymentConfirmation`; `apps/web/src/lib/chat-service.ts` `finalizeConfirmedPayment`, `loadThread` payment branch |
| PersistedTxIdBeforePrompt | `apps/web/src/lib/hcs.ts` `buildFrozenHbarTransfer`; `apps/web/src/lib/payment-pending.ts` `persistPendingPayment`, `saveReplacementPayment`; `apps/web/src/lib/chat-service.ts` `sendHbarInternal`; `apps/web/src/adapters/wallet-connect.ts` `executeTransaction` |

`scripts/check-source.mjs` reads those files and fails if a modeled guard or ordering is gone.
