# Payments

## Payment evidence is deduplicated by non-empty Telegram charge ID per kind

**Id:** 8f1c2d4e-6a7b-4c9d-9e0f-1a2b3c4d5e6f
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; spec-02 ticket-03 acceptance criteria; commits bb777f0, e7c4950, 984cfd9, 155bec6, 5c0ace7
**Revisit when:** payments gain settlement or invoice matching beyond evidence recording, or Telegram guarantees one charge ID per financial effect across kinds

`PaymentEvent` has a partial unique constraint on `(kind, telegram_payment_charge_id)` excluding empty charge IDs. `record_event` looks up an existing event by `kind` and charge ID and returns it instead of inserting, so concurrent submissions under different retry keys or repeats after restart produce one accepted record and conflicting evidence does not overwrite it. Distinct valid charge IDs and events with an empty charge ID remain independently recordable.

**Reason:** financial uniqueness must hold independently of request replay keys and process state, since the same successful payment can arrive under different keys or after a restart and must produce one financial effect. Returning the first accepted record preserves its evidence instead of letting a conflicting duplicate replace it. Excluding empty charge IDs stops unrelated events that lack an identifier from collapsing into one record, and scoping uniqueness by kind allows a refund event to reference the charge ID of its successful payment.

**Rejected alternative:** rely on `Idempotency-Key` or update-ID deduplication for payments, make the charge ID unique including empty strings, or make the charge ID unique across all kinds. Retry-key deduplication does not cover distinct keys or direct repeats after restart; a plain unique constraint would treat all missing identifiers as duplicates; ignoring kind would block a refund request that references the same charge as its successful payment.

## Deposit settlement matches approved charges and preserves funding evidence

**Id:** 98149580-1eaa-4e34-8d80-68a28369e7d8
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-06 implementation decisions and proof; ticket-02 acceptance criteria; commits 4834541, 316bba3, db6026f, d6e7ddb, 174ede1, 90eb47c, 51a89a9
**Revisit when:** other payment purposes settle, Telegram stops sending charge IDs or amounts, or refunds need evidence beyond the stored receipt

Successful payment evidence settles only an approved Deposit attempt whose non-empty charge ID, invoice payload, verified payer and XTR amount match, independently of current channel membership. The `PaymentReceipt` snapshots Customer, obligation, attempt, purpose, currency, external amount, credit applied, payload, Telegram and provider charge IDs and full evidence, with unique charge ID, one receipt per obligation and one Wallet spend per allocation. Receipt, credit spend, paid obligation, settled attempt, Order `awaiting_review` and the invitation cutoff commit in one transaction under Customer, attempt and obligation locks, so racing or replaying successes under different update IDs or retry keys produce one set of effects, a failed transaction leaves the reservation retryable, and a fully credit-funded Deposit settles directly on checkout with no invoice or receipt.

**Reason:** a receipt can arrive after access lapses or under a different retry key, and settlement must not be lost or doubled by membership or request state. Preserving the frozen funding split and full evidence on the receipt gives later source-matched refunds the original split and audit trail instead of recomputing from current allocations or Wallet state. Committing every financial and Order consequence with the receipt prevents partial settlement.

**Rejected alternative:** rely on update IDs, retry keys or Membership state to gate settlement, recompute funding at refund time, or settle across separate transactions. Distinct keys and updates can reference one charge, a departed Customer's completed payment must still settle, current allocations change after settlement, and separate transactions could leave a receipt, spend or review applied without the others.

## First Deposit settlement permanently closes invitation eligibility

**Id:** 2b9f8e11-1104-463f-8788-ed62647ebc1d
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-06 implementation decisions; ticket-02 acceptance criteria; commit 92c5c28
**Revisit when:** invitation eligibility moves to its own ledger or rewards may attach after a refunded Deposit

Settling a Customer's first Deposit sets `Customer.first_deposit_settled_at` once under a Customer lock. `attribute_invitation` also locks the invited Customer, preserves any existing valid attribution and rejects new attribution once the cutoff exists. The cutoff is stored on the Customer independently of the current obligation, Order or fulfillment state.

**Reason:** invitation attribution and first Deposit settlement race, so both operations lock the same Customer to let only one outcome commit. Persisting the cutoff separately from mutable payment and Order state makes closure monotonic: a later refund or reopening of the obligation cannot restore eligibility for a later invitation link.

**Rejected alternative:** derive eligibility from the Deposit obligation status or Order state, or allow a refund to reopen attribution. Mutable payment or fulfillment changes would reopen eligibility and let a later inviter claim a Customer who already qualified before being attributed.

## Uncertain approved charges stay pending and unconfirmed evidence becomes reconciliation cases

**Id:** f5a1b808-e17c-4b9c-9992-918a06983b5a
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-06 implementation decisions; ticket-03 acceptance criteria; commits 44313cf, 49a573f, fcc24a5, c2a82bc
**Revisit when:** Telegram exposes a charge-status lookup, payment purposes other than Deposits need reconciliation, or Managers gain a confirmed evidence-recording workflow

When an approved attempt's charge outcome is uncertain, `mark_attempt_uncertainty` moves it from `active` to `pending`, records an `attempt_uncertain` reconciliation case with its reason and evidence references, and keeps the Wallet reservation. The partial unique active-attempt constraint covers both `active` and `pending`, and `start_deposit` refuses while either exists, so cancellation, expiry and replacement checkout cannot release or reassign the credit until verified evidence arrives. Successful payment evidence that cannot safely settle — missing charge ID, payload, payer, amount or currency mismatch, an unsupported or unapproved attempt, a conflicting replay of an accepted charge, or a distinct charge for an already-settled obligation — is recorded as an `unmatched_payment` or `conflicting_payment` case keyed by a normalized evidence fingerprint, without a receipt, spend or settlement. An identical replay adds no case. A later verified success settles the pending attempt once and resolves only its matching `attempt_uncertain` case; other pending cases remain.

**Reason:** Telegram can deliver a charge result after the local request is lost, and another success can arrive under a different update or charge ID while state is uncertain. Keeping the approved attempt pending preserves the frozen reservation and prevents a cancel/expiry or new invoice from double-spending or orphaning a charge that may have succeeded, while quarantining unmatched or conflicting evidence preserves it for review without guessing whether it created a second financial effect. Deduplicating cases by evidence fingerprint makes retries and replays harmless, and resolving only matching attempt cases on verified settlement closes the uncertainty without hiding unrelated conflicts.

**Rejected alternative:** treat an uncertain charge as a failure and release credit, leave the attempt active so normal cancellation or replacement checkout proceeds, drop unmatched or conflicting evidence, or overwrite the accepted receipt and settle again. Releasing or replacing the reservation could lose paid credit or charge the Customer twice; dropping evidence hides money that may have arrived; overwriting the accepted receipt or settling a second charge would produce duplicate or contradictory financial effects.

## Managers see payment reconciliation cases through read-only Unfold views

**Id:** f6b339e6-efd8-4cc0-b732-c1840ba0a219
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 read-only Manager work-list convention; spec-06 ticket-03 acceptance criteria; commits 44313cf, c2a82bc
**Revisit when:** Managers can record verified reconciliation evidence through a controlled workflow, or role-based access beyond staff/superuser is required

`PaymentObligation`, `PaymentAttempt`, `PaymentReceipt` and `PaymentReconciliationCase` are registered in the Unfold admin with add, change and delete disabled. Lists show references, statuses, safe reasons, Customer identity, purpose, amounts and evidence references derived from stored case and attempt links rather than mutating controls. Authorized Manager access is required, and raw payment payloads are not written to logs.

**Reason:** Managers need to identify uncertain approved attempts and unmatched or conflicting payments without editing financial state by hand. Read-only projections keep the settlement and case-recording seams authoritative while making unresolved cases and their references visible, and disabling mutation prevents a manual status change from marking an obligation settled or triggering an automatic retry of an uncertain charge.

**Rejected alternative:** allow Managers to edit attempt or obligation status, or expose raw payloads in admin or logs. Direct edits could falsely mark a paid obligation or retry a charge that already succeeded, while raw evidence and provider data can leak credentials or private payment details.

## Top-up funds externally and settles into a receipt-linked unrestricted grant

**Id:** 5271daa9-44ae-47aa-b14d-ab1704ca7d97
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-06 implementation decisions and proof; ticket-04 acceptance criteria; commits 863f9b9, 065dc01, f7dd0d6, 77654b7
**Revisit when:** Wallet top-ups may be funded with existing credit, top-ups gain Order or Referral consequences, or refunds need more than the receipt-linked grant source

Top-up attempts have no payment obligation and always expose zero applied Wallet credit with the full whole-Star amount due in XTR, even when Wallet credit is available. Cancellation and expiry use the shared attempt lifecycle without installment credit release, and verified success records an obligation-less `top_up` receipt then creates one unrestricted Wallet grant with `source_reference=top-up-receipt:<receipt_id>` in the same transaction. Settlement leaves Orders, invitation eligibility and Referral Rewards untouched; repeated evidence under a new update ID or retry key and after membership lapses returns the Wallet view without adding another receipt or grant, while conflicting evidence becomes a reconciliation case.

**Reason:** spec-06 limits eligible Wallet credit to installments and requires a top-up to create one shop-wide grant linked to its Stars receipt, so the top-up funds externally at full amount and settles atomically with its receipt. Linking the grant to the created receipt gives the resulting credit a stable source identity for replay and later refunds, and keeping top-up outside Order obligations avoids attaching installment settlement, review, invitation-eligibility or Referral Reward consequences to a balance purchase that has no Order.

**Rejected alternative:** let top-ups reserve eligible credit like installments, or settle them through a Quote/obligation and an unrelated grant source. Applying available credit would conflict with installment-only credit eligibility and reduce the external Stars purchased, while reusing Order settlement would attach review, invitation and Referral consequences to a balance top-up; an unlinked grant source would not tie granted credit back to its Stars receipt.

## Final Payment settles atomically with version-bound release and linked Referral Reward

**Id:** af55c6a0-c47b-4bef-b6cc-2a30e7a7f711
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-06 and spec-03 implementation decisions; ticket-05 acceptance criteria; commits 2f43de0, 5f4bd99, caf3c25, fac68dd, 61c6cbb
**Revisit when:** Spec-09 replaces the readiness fixture or file-delivery worker, Referral Reward amounts or graph rules change, or release requests may be cancelled or rewritten after settlement

Final Payment reuses the installment checkout split and fixed Quote obligation only when the Order is `ready_for_final_payment`, settles a fully credit-funded attempt directly without an invoice, and accepts verified XTR evidence independently of membership. Settlement commits the credit spend, receipt, paid obligation, settled attempt, matching case resolutions, Order `paid_awaiting_delivery`, one per-Order Referral Reward and one `file_release` outbox request keyed by `release:<order.reference>:v<version>` in a single transaction. The Reward enforces one per Order, links to its obligation and the inviter's Wallet grant, and grants 100 Stars with `source_reference=referral-reward:<order.reference>` from the persisted invitation attribution; unattributed Orders create no reward. The queued request remains pending work only and sends no file or starts no free Revision period until Spec-09's fresh access check.

**Reason:** a Final Payment can race or replay under different retry keys and can settle after membership lapses, so one transaction with database uniqueness on the Order, obligation and receipt must decide all financial and fulfillment consequences together; otherwise a failure in reward or release could leave a paid Order with missing consequences or retry into duplicates. Queueing release instead of sending directly keeps access re-verification and file delivery in Spec-09, while binding the request to the Order version prevents an older settlement from releasing stale content after a later change.

**Rejected alternative:** send the file from settlement or start the Revision period on payment, recompute the reward per attempt or allow multiple rewards per Order, or commit release and reward in separate transactions. Sending directly would bypass Spec-09's fresh access check and could deliver to a lapsed member while also starting the free Revision period prematurely; per-attempt or unlinked rewards could duplicate under races and lose the settlement evidence link; separate transactions could leave partial financial effects after a failure.

## Revision fee is funded externally and settles into awaiting Manager confirmation

**Id:** c1f8e7fa-9bce-40cf-b52b-a2c7b0b7503d
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-06 and spec-10 implementation decisions; ticket-06 acceptance criteria; commits 328558c, 88faa28, 4fc2e3c, 39a7042
**Revisit when:** Spec-10 replaces the payable-Revision fixture or Manager confirmation seam, Revision fees may use Wallet credit, or fee settlement begins to confirm the Revision or start a turnaround

A Revision fee is always funded externally in XTR for the stored `Revision.fee` with zero applied Wallet credit and the full amount due, even when the Customer has sufficient Wallet credit. Checkout derives the amount and owner from the locked Revision, rejects free, already-settled, inaccessible or amount-mismatched requests and shares the single active-attempt guard per Customer with other purposes. Verified success records one obligation-less `revision_fee` receipt, marks the Revision `awaiting_confirmation` with `fee_settled_at`, settles the attempt and resolves matching uncertainty cases in one transaction; replays change nothing, distinct charges become reconciliation cases, and settlement leaves the Order unconfirmed, starts no turnaround and creates no Wallet, Order obligation, Referral Reward or release request.

**Reason:** spec-06 limits Wallet credit to installments and treats the stored Revision fee as authoritative, so collecting it externally keeps the full fee due and prevents a caller or current balance from changing the amount. Payment only proves the fee is settled and exposes that status to the Manager confirmation seam in Spec-10; confirming the Revision or starting turnaround during settlement would bypass that separate decision. One transaction with the receipt makes retries and concurrent evidence safe and keeps failed settlement retryable without stray financial or fulfillment effects.

**Rejected alternative:** apply available Wallet credit to the Revision fee, accept a caller-supplied amount as authoritative, settle through an Order payment obligation, or confirm the Revision and start turnaround on payment. Wallet credit would conflict with installment-only eligibility and reduce the externally collected fee; a caller amount could collect a different amount from the stored fee; an Order obligation would attach Order settlement and fulfillment consequences to a fee-only payment; and confirming on payment would bypass the Manager confirmation seam and prematurely start turnaround.
