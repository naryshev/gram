---------------------------- MODULE HbarPayment ----------------------------
(*
  Model of Gram HBAR payment send, confirmation, resend, retry, reload,
  and same-browser tabs. Names follow apps/web payment code.

  One atomic TLA+ action is one atomic step in the code: a synchronous
  localStorage write, a lock acquire or release, or one await boundary.
*)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS Tabs, MaxTx, Mutant, MaxReloads

ASSUME MaxTx \in Nat /\ MaxTx >= 1
ASSUME MaxReloads \in Nat
ASSUME Mutant \in {
  "none",
  "promptBeforePersist",
  "resendAutoSubmit",
  "confirmWithoutMirror",
  "noLock",
  "skipIdempotentMark"
}

TxIds == 1..MaxTx
NoTab == "none"
Statuses == {"absent", "pending", "confirming", "confirmed", "failed", "rejected", "uncertain"}
Mirrors == {"unknown", "missing", "success", "failed"}
Pcs == {
  "idle", "needLock", "locked", "guarded", "prompting", "ready",
  "frozen", "saved", "posted", "wallet", "confirming", "done"
}

VARIABLES
  lockHolder,
  pc,
  confirmResend,
  tabTx,
  nextTx,
  frozen,
  persisted,
  status,
  replacedBy,
  mirror,
  prompted,
  submitted,
  confirmedIds,
  markCount,
  shownConfirmed,
  resendOpen,
  resendDefaultCancel,
  userAcceptedResend,
  orphaned,
  reloads,
  currentIntent,
  txIntent

vars == <<
  lockHolder, pc, confirmResend, tabTx, nextTx, frozen, persisted, status,
  replacedBy, mirror, prompted, submitted, confirmedIds, markCount,
  shownConfirmed, resendOpen, resendDefaultCancel, userAcceptedResend,
  orphaned, reloads, currentIntent, txIntent
>>

LiveStatuses == {"pending", "confirming"}
RetryableStatuses == {"failed", "rejected", "uncertain", "pending", "confirming"}

HasOpenPending ==
  \E t \in TxIds : persisted[t] /\ status[t] \in LiveStatuses /\ replacedBy[t] = 0

OpenPendingTx ==
  CHOOSE t \in TxIds :
    /\ persisted[t]
    /\ status[t] \in LiveStatuses
    /\ replacedBy[t] = 0
    /\ \A u \in TxIds :
          ~(/\ persisted[u] /\ status[u] \in LiveStatuses /\ replacedBy[u] = 0 /\ u < t)

HasUncertain ==
  \/ \E t \in TxIds : persisted[t] /\ status[t] = "uncertain" /\ replacedBy[t] = 0
  \/ /\ orphaned
     /\ HasOpenPending
     /\ \E t \in TxIds :
           /\ persisted[t]
           /\ status[t] \in LiveStatuses
           /\ replacedBy[t] = 0
           /\ mirror[t] # "success"

SuccessfulSubmitted ==
  { t \in submitted : mirror[t] = "success" }

Init ==
  /\ lockHolder = NoTab
  /\ pc = [t \in Tabs |-> "idle"]
  /\ confirmResend = [t \in Tabs |-> FALSE]
  /\ tabTx = [t \in Tabs |-> 0]
  /\ nextTx = 1
  /\ frozen = [i \in TxIds |-> FALSE]
  /\ persisted = [i \in TxIds |-> FALSE]
  /\ status = [i \in TxIds |-> "absent"]
  /\ replacedBy = [i \in TxIds |-> 0]
  /\ mirror = [i \in TxIds |-> "unknown"]
  /\ prompted = {}
  /\ submitted = {}
  /\ confirmedIds = {}
  /\ markCount = [i \in TxIds |-> 0]
  /\ shownConfirmed = {}
  /\ resendOpen = FALSE
  /\ resendDefaultCancel = TRUE
  /\ userAcceptedResend = FALSE
  /\ orphaned = FALSE
  /\ reloads = 0
  /\ currentIntent = 1
  /\ txIntent = [i \in TxIds |-> 0]

StartSend(tab) ==
  /\ pc[tab] = "idle"
  /\ ~resendOpen
  /\ pc' = [pc EXCEPT ![tab] = "needLock"]
  /\ confirmResend' = [confirmResend EXCEPT ![tab] = FALSE]
  /\ tabTx' = [tabTx EXCEPT ![tab] = 0]
  /\ currentIntent' =
        IF \E t \in TxIds : status[t] = "confirmed" /\ txIntent[t] = currentIntent
          THEN currentIntent + 1
          ELSE currentIntent
  /\ UNCHANGED <<
        lockHolder, nextTx, frozen, persisted, status, replacedBy, mirror,
        prompted, submitted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, txIntent
     >>

AcquireLock(tab) ==
  /\ pc[tab] = "needLock"
  /\ \/ lockHolder = NoTab
     \/ Mutant = "noLock"
  /\ lockHolder' = IF Mutant = "noLock" THEN lockHolder ELSE tab
  /\ pc' = [pc EXCEPT ![tab] = "locked"]
  /\ UNCHANGED <<
        confirmResend, tabTx, nextTx, frozen, persisted, status, replacedBy,
        mirror, prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendOpen, resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

GuardUncertainPayments(tab) ==
  /\ pc[tab] = "locked"
  /\ \/ Mutant = "noLock"
     \/ lockHolder = tab
  /\ LET successTx == { t \in TxIds : persisted[t] /\ replacedBy[t] = 0 /\ mirror[t] = "success" }
         recentPersisted == \E t \in TxIds : persisted[t] /\ replacedBy[t] = 0
         needsPrompt ==
           /\ successTx = {}
           /\ \/ HasUncertain
              \/ recentPersisted /\ ~HasOpenPending
     IN
     /\ IF successTx # {}
          THEN /\ pc' = [pc EXCEPT ![tab] = "confirming"]
               /\ tabTx' = [tabTx EXCEPT ![tab] = CHOOSE t \in successTx : TRUE]
               /\ resendOpen' = resendOpen
               /\ confirmResend' = confirmResend
          ELSE IF needsPrompt /\ ~confirmResend[tab] /\ Mutant # "resendAutoSubmit"
          THEN /\ pc' = [pc EXCEPT ![tab] = "prompting"]
               /\ tabTx' = tabTx
               /\ resendOpen' = TRUE
               /\ confirmResend' = confirmResend
          ELSE /\ pc' = [pc EXCEPT ![tab] = "guarded"]
               /\ tabTx' = tabTx
               /\ resendOpen' = resendOpen
               /\ confirmResend' =
                    IF needsPrompt /\ Mutant = "resendAutoSubmit"
                      THEN [confirmResend EXCEPT ![tab] = TRUE]
                      ELSE confirmResend
     /\ UNCHANGED <<
           lockHolder, nextTx, frozen, persisted, status, replacedBy, mirror,
           prompted, submitted, confirmedIds, markCount, shownConfirmed,
           resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
        >>

CancelResend(tab) ==
  /\ pc[tab] = "prompting"
  /\ resendOpen
  /\ pc' = [pc EXCEPT ![tab] = "done"]
  /\ resendOpen' = FALSE
  /\ lockHolder' = IF lockHolder = tab THEN NoTab ELSE lockHolder
  /\ UNCHANGED <<
        confirmResend, tabTx, nextTx, frozen, persisted, status, replacedBy,
        mirror, prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

AcceptResend(tab) ==
  /\ pc[tab] = "prompting"
  /\ resendOpen
  /\ pc' = [pc EXCEPT ![tab] = "guarded"]
  /\ confirmResend' = [confirmResend EXCEPT ![tab] = TRUE]
  /\ resendOpen' = FALSE
  /\ userAcceptedResend' = TRUE
  /\ currentIntent' =
        IF \E t \in TxIds : status[t] = "confirmed" /\ txIntent[t] = currentIntent
          THEN currentIntent + 1
          ELSE currentIntent
  /\ UNCHANGED <<
        lockHolder, tabTx, nextTx, frozen, persisted, status, replacedBy, mirror,
        prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendDefaultCancel, orphaned, reloads, txIntent
     >>

ResumeOpenPending(tab) ==
  /\ pc[tab] = "guarded"
  /\ HasOpenPending
  /\ ~confirmResend[tab]
  /\ tabTx' = [tabTx EXCEPT ![tab] = OpenPendingTx]
  /\ pc' = [pc EXCEPT ![tab] = "confirming"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, nextTx, frozen, persisted, status, replacedBy,
        mirror, prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendOpen, resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

ReadyToFreeze(tab) ==
  /\ pc[tab] = "guarded"
  /\ \/ ~HasOpenPending
     \/ confirmResend[tab]
  /\ ~(HasUncertain /\ ~confirmResend[tab])
  /\ ~(
        ~confirmResend[tab]
        /\ ~HasOpenPending
        /\ \E t \in TxIds : persisted[t] /\ replacedBy[t] = 0
     )
  /\ pc' = [pc EXCEPT ![tab] = "ready"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, mirror, prompted, submitted, confirmedIds, markCount,
        shownConfirmed, resendOpen, resendDefaultCancel, userAcceptedResend,
        orphaned, reloads, currentIntent, txIntent
     >>

BuildFrozenHbarTransfer(tab) ==
  /\ pc[tab] = "ready"
  /\ nextTx <= MaxTx
  /\ LET newId == nextTx
         oldOpen == IF HasOpenPending THEN OpenPendingTx ELSE 0
         oldUncertain ==
           IF \E t \in TxIds : persisted[t] /\ status[t] = "uncertain" /\ replacedBy[t] = 0
             THEN CHOOSE t \in TxIds : persisted[t] /\ status[t] = "uncertain" /\ replacedBy[t] = 0
             ELSE 0
         oldTx == IF oldOpen # 0 THEN oldOpen ELSE oldUncertain
     IN
     /\ tabTx' = [tabTx EXCEPT ![tab] = newId]
     /\ nextTx' = nextTx + 1
     /\ frozen' = [frozen EXCEPT ![newId] = TRUE]
     /\ status' = [status EXCEPT ![newId] = "pending"]
     /\ txIntent' = [txIntent EXCEPT ![newId] = currentIntent]
     /\ replacedBy' =
          IF confirmResend[tab] /\ oldTx # 0
            THEN [replacedBy EXCEPT ![oldTx] = newId]
            ELSE replacedBy
     /\ pc' = [pc EXCEPT ![tab] = "frozen"]
     /\ UNCHANGED <<
           lockHolder, confirmResend, persisted, mirror, prompted, submitted,
           confirmedIds, markCount, shownConfirmed, resendOpen,
           resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent
        >>

PersistPendingPayment(tab) ==
  /\ pc[tab] = "frozen"
  /\ tabTx[tab] \in TxIds
  /\ frozen[tabTx[tab]]
  /\ persisted' = [persisted EXCEPT ![tabTx[tab]] = TRUE]
  /\ pc' = [pc EXCEPT ![tab] = "saved"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, tabTx, nextTx, frozen, status, replacedBy,
        mirror, prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendOpen, resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

AnnouncePaymentPending(tab) ==
  /\ pc[tab] = "saved"
  /\ pc' = [pc EXCEPT ![tab] = "posted"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, mirror, prompted, submitted, confirmedIds, markCount,
        shownConfirmed, resendOpen, resendDefaultCancel, userAcceptedResend,
        orphaned, reloads, currentIntent, txIntent
     >>

MarkConfirmingAndPromptWallet(tab) ==
  /\ \/ /\ Mutant = "promptBeforePersist"
        /\ pc[tab] = "frozen"
     \/ /\ Mutant # "promptBeforePersist"
        /\ pc[tab] = "posted"
        /\ persisted[tabTx[tab]]
  /\ tabTx[tab] \in TxIds
  /\ status' = [status EXCEPT ![tabTx[tab]] = "confirming"]
  /\ prompted' = prompted \cup {tabTx[tab]}
  /\ pc' = [pc EXCEPT ![tab] = "wallet"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, tabTx, nextTx, frozen, persisted, replacedBy,
        mirror, submitted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

WalletApprove(tab) ==
  /\ pc[tab] = "wallet"
  /\ status[tabTx[tab]] # "confirmed"
  /\ submitted' = submitted \cup {tabTx[tab]}
  /\ mirror' = [mirror EXCEPT ![tabTx[tab]] =
        IF mirror[tabTx[tab]] = "unknown" THEN "missing" ELSE mirror[tabTx[tab]]]
  /\ pc' = [pc EXCEPT ![tab] = "confirming"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, prompted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

WalletReject(tab) ==
  /\ pc[tab] = "wallet"
  /\ status[tabTx[tab]] # "confirmed"
  /\ mirror[tabTx[tab]] # "success"
  /\ status' = [status EXCEPT ![tabTx[tab]] = "rejected"]
  /\ persisted' = [persisted EXCEPT ![tabTx[tab]] = TRUE]
  /\ mirror' = [mirror EXCEPT ![tabTx[tab]] = "failed"]
  /\ pc' = [pc EXCEPT ![tab] = "done"]
  /\ lockHolder' = IF lockHolder = tab THEN NoTab ELSE lockHolder
  /\ UNCHANGED <<
        confirmResend, tabTx, nextTx, frozen, replacedBy, prompted,
        submitted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

WalletLost(tab) ==
  /\ pc[tab] = "wallet"
  /\ status[tabTx[tab]] # "confirmed"
  /\ submitted' = submitted \cup {tabTx[tab]}
  /\ mirror' = [mirror EXCEPT ![tabTx[tab]] =
        IF mirror[tabTx[tab]] = "unknown" THEN "missing" ELSE mirror[tabTx[tab]]]
  /\ pc' = [pc EXCEPT ![tab] = "confirming"]
  /\ UNCHANGED <<
        lockHolder, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, prompted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

MirrorRecordSuccess(tx) ==
  /\ tx \in TxIds
  /\ frozen[tx]
  /\ status[tx] # "rejected"
  /\ mirror[tx] \in {"unknown", "missing"}
  /\ ~orphaned
  /\ mirror' = [mirror EXCEPT ![tx] = "success"]
  /\ UNCHANGED <<
        lockHolder, pc, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendOpen, resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

MirrorRecordFailed(tx) ==
  /\ tx \in TxIds
  /\ frozen[tx]
  /\ mirror[tx] \in {"unknown", "missing"}
  /\ mirror' = [mirror EXCEPT ![tx] = "failed"]
  /\ UNCHANGED <<
        lockHolder, pc, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, prompted, submitted, confirmedIds, markCount, shownConfirmed,
        resendOpen, resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

FinalizeConfirmedPayment(tab) ==
  /\ pc[tab] = "confirming"
  /\ tabTx[tab] \in TxIds
  /\ \/ /\ Mutant = "confirmWithoutMirror"
        /\ tabTx[tab] \in submitted
     \/ /\ Mutant # "confirmWithoutMirror"
        /\ mirror[tabTx[tab]] = "success"
  /\ status[tabTx[tab]] # "rejected"
  /\ LET tx == tabTx[tab]
         already == tx \in confirmedIds
     IN
     /\ confirmedIds' = confirmedIds \cup {tx}
     /\ markCount' = [markCount EXCEPT ![tx] =
          IF Mutant = "skipIdempotentMark"
            THEN markCount[tx] + 1
            ELSE IF already THEN markCount[tx] ELSE 1]
     /\ shownConfirmed' = shownConfirmed \cup {tx}
     /\ status' = [status EXCEPT ![tx] = "confirmed"]
     /\ persisted' = [persisted EXCEPT ![tx] = TRUE]
     /\ pc' = [pc EXCEPT ![tab] = "done"]
     /\ lockHolder' = IF lockHolder = tab THEN NoTab ELSE lockHolder
     /\ UNCHANGED <<
           confirmResend, tabTx, nextTx, frozen, replacedBy, mirror, prompted,
           submitted, resendOpen, resendDefaultCancel, userAcceptedResend,
           orphaned, reloads, currentIntent, txIntent
        >>

MarkFailedFromMirror(tab) ==
  /\ pc[tab] = "confirming"
  /\ tabTx[tab] \in TxIds
  /\ mirror[tabTx[tab]] = "failed"
  /\ status' = [status EXCEPT ![tabTx[tab]] = "failed"]
  /\ pc' = [pc EXCEPT ![tab] = "done"]
  /\ lockHolder' = IF lockHolder = tab THEN NoTab ELSE lockHolder
  /\ UNCHANGED <<
        confirmResend, tabTx, nextTx, frozen, persisted, replacedBy, mirror,
        prompted, submitted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

StayConfirming(tab) ==
  /\ pc[tab] = "confirming"
  /\ tabTx[tab] \in TxIds
  /\ mirror[tabTx[tab]] \in {"unknown", "missing"}
  /\ Mutant # "confirmWithoutMirror" \/ tabTx[tab] \notin submitted
  /\ pc' = [pc EXCEPT ![tab] = "done"]
  /\ lockHolder' = IF lockHolder = tab THEN NoTab ELSE lockHolder
  /\ status' = [status EXCEPT ![tabTx[tab]] =
        IF status[tabTx[tab]] = "pending" THEN "confirming" ELSE status[tabTx[tab]]]
  /\ UNCHANGED <<
        confirmResend, tabTx, nextTx, frozen, persisted, replacedBy, mirror,
        prompted, submitted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

AdvanceOrphanWindow ==
  /\ ~orphaned
  /\ \E t \in TxIds : persisted[t] /\ status[t] \in LiveStatuses \cup {"uncertain"}
  /\ orphaned' = TRUE
  /\ UNCHANGED <<
        lockHolder, pc, confirmResend, tabTx, nextTx, frozen, persisted, status,
        replacedBy, mirror, prompted, submitted, confirmedIds, markCount,
        shownConfirmed, resendOpen, resendDefaultCancel, userAcceptedResend, reloads,
        currentIntent, txIntent
     >>

MarkOrphanUncertain ==
  /\ orphaned
  /\ \E t \in TxIds :
        /\ persisted[t]
        /\ status[t] \in LiveStatuses
        /\ replacedBy[t] = 0
        /\ mirror[t] \in {"unknown", "missing"}
  /\ LET t == CHOOSE u \in TxIds :
                /\ persisted[u]
                /\ status[u] \in LiveStatuses
                /\ replacedBy[u] = 0
                /\ mirror[u] \in {"unknown", "missing"}
     IN
     /\ status' = [status EXCEPT ![t] = "uncertain"]
     /\ UNCHANGED <<
           lockHolder, pc, confirmResend, tabTx, nextTx, frozen, persisted,
           replacedBy, mirror, prompted, submitted, confirmedIds, markCount,
           shownConfirmed, resendOpen, resendDefaultCancel, userAcceptedResend,
           orphaned, reloads, currentIntent, txIntent
        >>

ReloadTab(tab) ==
  /\ reloads < MaxReloads
  /\ pc[tab] # "idle"
  /\ pc' = [pc EXCEPT ![tab] = "idle"]
  /\ confirmResend' = [confirmResend EXCEPT ![tab] = FALSE]
  /\ tabTx' = [tabTx EXCEPT ![tab] = 0]
  /\ lockHolder' = IF lockHolder = tab THEN NoTab ELSE lockHolder
  /\ resendOpen' = IF pc[tab] = "prompting" THEN FALSE ELSE resendOpen
  /\ reloads' = reloads + 1
  /\ UNCHANGED <<
        nextTx, frozen, persisted, status, replacedBy, mirror, prompted,
        submitted, confirmedIds, markCount, shownConfirmed, resendDefaultCancel,
        userAcceptedResend, orphaned, currentIntent, txIntent
     >>

RetryPayment(tab) ==
  /\ pc[tab] = "idle"
  /\ ~resendOpen
  /\ \E t \in TxIds : persisted[t] /\ status[t] \in RetryableStatuses /\ replacedBy[t] = 0
  /\ LET t == CHOOSE u \in TxIds :
                persisted[u] /\ status[u] \in RetryableStatuses /\ replacedBy[u] = 0
     IN
     /\ tabTx' = [tabTx EXCEPT ![tab] = t]
     /\ \/ /\ mirror[t] = "success"
           /\ pc' = [pc EXCEPT ![tab] = "confirming"]
           /\ confirmResend' = confirmResend
        \/ /\ mirror[t] # "success"
           /\ status[t] \in LiveStatuses
           /\ ~orphaned
           /\ pc' = [pc EXCEPT ![tab] = "confirming"]
           /\ confirmResend' = confirmResend
        \/ /\ mirror[t] # "success"
           /\ \/ status[t] \in {"failed", "rejected", "uncertain"}
              \/ orphaned
           /\ pc' = [pc EXCEPT ![tab] = "needLock"]
           /\ confirmResend' = [confirmResend EXCEPT ![tab] = FALSE]
     /\ UNCHANGED <<
           lockHolder, nextTx, frozen, persisted, status, replacedBy, mirror,
           prompted, submitted, confirmedIds, markCount, shownConfirmed,
           resendOpen, resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
        >>

ReturnIdle(tab) ==
  /\ pc[tab] = "done"
  /\ pc' = [pc EXCEPT ![tab] = "idle"]
  /\ confirmResend' = [confirmResend EXCEPT ![tab] = FALSE]
  /\ tabTx' = [tabTx EXCEPT ![tab] = 0]
  /\ UNCHANGED <<
        lockHolder, nextTx, frozen, persisted, status, replacedBy, mirror,
        prompted, submitted, confirmedIds, markCount, shownConfirmed, resendOpen,
        resendDefaultCancel, userAcceptedResend, orphaned, reloads, currentIntent, txIntent
     >>

Done ==
  /\ \A t \in Tabs : pc[t] \in {"idle", "done"}
  /\ lockHolder = NoTab
  /\ ~resendOpen
  /\ UNCHANGED vars

Next ==
  \/ \E tab \in Tabs :
        \/ StartSend(tab)
        \/ AcquireLock(tab)
        \/ GuardUncertainPayments(tab)
        \/ CancelResend(tab)
        \/ AcceptResend(tab)
        \/ ResumeOpenPending(tab)
        \/ ReadyToFreeze(tab)
        \/ BuildFrozenHbarTransfer(tab)
        \/ PersistPendingPayment(tab)
        \/ AnnouncePaymentPending(tab)
        \/ MarkConfirmingAndPromptWallet(tab)
        \/ WalletApprove(tab)
        \/ WalletReject(tab)
        \/ WalletLost(tab)
        \/ FinalizeConfirmedPayment(tab)
        \/ MarkFailedFromMirror(tab)
        \/ StayConfirming(tab)
        \/ ReloadTab(tab)
        \/ RetryPayment(tab)
        \/ ReturnIdle(tab)
  \/ \E tx \in TxIds :
        \/ MirrorRecordSuccess(tx)
        \/ MirrorRecordFailed(tx)
  \/ AdvanceOrphanWindow
  \/ MarkOrphanUncertain
  \/ Done

Spec == Init /\ [][Next]_vars

ChargeOnce ==
  \A i \in 1..MaxTx :
    Cardinality({ t \in SuccessfulSubmitted : txIntent[t] = i }) <= 1

NoDoubleMarkPaid ==
  /\ \A t \in TxIds : markCount[t] <= 1
  /\ \A i \in 1..MaxTx :
        Cardinality({ t \in confirmedIds : txIntent[t] = i }) <= 1

(* A second distinct wallet prompt for the same intent is allowed only after
   the user accepts resend, or after the earlier tx is a terminal failed or
   rejected row that retryPayment may replace. *)
ResendRequiresConfirm ==
  /\ resendDefaultCancel
  /\ \A i \in 1..MaxTx :
        LET promptedForIntent == { t \in prompted : txIntent[t] = i } IN
        \/ Cardinality(promptedForIntent) <= 1
        \/ userAcceptedResend
        \/ \E t \in promptedForIntent : status[t] \in {"failed", "rejected"}

ConfirmedOnlyIfMirrorSuccess ==
  \A t \in shownConfirmed : mirror[t] = "success"

PersistedTxIdBeforePrompt ==
  \A t \in prompted : persisted[t]

TypeOK ==
  /\ lockHolder \in Tabs \cup {NoTab}
  /\ pc \in [Tabs -> Pcs]
  /\ nextTx \in 1..(MaxTx + 1)
  /\ frozen \in [TxIds -> BOOLEAN]
  /\ persisted \in [TxIds -> BOOLEAN]
  /\ status \in [TxIds -> Statuses]
  /\ mirror \in [TxIds -> Mirrors]
  /\ prompted \subseteq TxIds
  /\ submitted \subseteq TxIds
  /\ confirmedIds \subseteq TxIds
  /\ shownConfirmed \subseteq TxIds
  /\ reloads \in 0..MaxReloads
=============================================================================
