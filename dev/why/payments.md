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
