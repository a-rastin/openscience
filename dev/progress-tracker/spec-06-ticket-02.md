# Spec-06 / Ticket-02: Settle the Deposit and open Order review

[Ticket-02](../tickets/spec-06/ticket-02.md) · [Spec-06](../specs/spec-06.md)

**Status:** implemented

## What changed

- Added `PaymentReceipt` with migrations `0007_paymentreceipt` and `0008_paymentreceipt_credit_applied`, storing Customer, obligation, one-to-one attempt, purpose, currency, external amount, preserved credit applied, invoice payload, unique Telegram charge ID, provider charge ID and full evidence, with positive-amount and one-receipt-per-obligation constraints. (`payments/models.py`, `payments/migrations/0007_paymentreceipt.py`, `payments/migrations/0008_paymentreceipt_credit_applied.py`)
- Added `handle_successful_payment` to match a verified payer, approved invoice payload, XTR currency, exact amount and non-empty charge ID under Customer, attempt and obligation locks independently of membership; it posts the receipt, spends the frozen Wallet allocations, marks the obligation paid and attempt settled, moves the Order to awaiting review and sets the invitation cutoff in one transaction, replays committed charges and obligations once, leaves a failed settlement transaction retryable, and returns the settled Order detail for repeated checkout. (`payments/services.py`, `access/views.py`)
- Updated `start_deposit` to settle a fully credit-funded Deposit directly with the same Order effects and no invoice or receipt, and to replay the committed Order detail once the obligation is paid. (`payments/services.py`)
- Added `Customer.first_deposit_settled_at` with migration `0008_customer_first_deposit_settled_at`, plus `close_invitation_eligibility` and locked `attribute_invitation` so attribution and first Deposit settlement serialize, prior attribution is preserved and the cutoff persists independently of payment or fulfillment state across later refunds. (`access/models.py`, `access/migrations/0008_customer_first_deposit_settled_at.py`, `referrals/services.py`)
- Added five spec-06 ticket-02 scenarios with `tests/tdd/index.md` entries and aligned the ticket-01 direct-settlement expectation with the new settled Order detail response. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec06-ticket02-test01.test.ts` — After approving 325 XTR for a 425-Star Deposit with 100 reserved credits, no spend, receipt, obligation change or review occurs before success; after membership lapses, a matching success persists one receipt, spends the original 100-credit allocation, pays the Deposit and moves the Order to awaiting review.
- `tests/tdd/spec06-ticket02-test02.test.ts` — Only a verified payer, approved invoice payload, XTR currency, exact amount and non-empty charge ID settle, while the original credit-applied funding, allocation, approval evidence and complete receipt evidence stay preserved.
- `tests/tdd/spec06-ticket02-test03.test.ts` — Racing and replaying matching successes under different update IDs and retry keys commit one receipt, one spend and one review, while a distinct charge for the same obligation adds no second settlement and a failed settlement transaction leaves the reservation and unpaid obligation retryable.
- `tests/tdd/spec06-ticket02-test04.test.ts` — A fully credit-funded Deposit settles directly on checkout with one spend, no invoice or charge receipt, the awaiting-review Order detail response, and no extra attempt on retry under a different key.
- `tests/tdd/spec06-ticket02-test05.test.ts` — First Deposit settlement preserves prior invitation attribution, rejects later attribution even after the Deposit is refunded, and serializes against attribution racing a successful payment.

Full Vitest suite: `161 tests passed`. Full pytest suite: `112 passed`. `makemigrations --check --dry-run` reported no changes. Implementation history includes commits `4834541`, `316bba3`, `db6026f`, `d6e7ddb`, `174ede1`, `90eb47c`, `51a89a9`, `ae00cab` and `92c5c28`.

## Files and areas touched

- `payments/models.py`, `payments/migrations/0007_paymentreceipt.py`, `payments/migrations/0008_paymentreceipt_credit_applied.py`: receipt snapshot, evidence and uniqueness constraints.
- `payments/services.py`: successful-payment matching, atomic single-effect settlement, replay and rollback retry, and direct settlement of fully credit-funded Deposits.
- `access/models.py`, `access/migrations/0008_customer_first_deposit_settled_at.py`, `access/views.py`: Customer cutoff field and success update routing.
- `referrals/services.py`: locked invitation attribution and cutoff enforcement against first Deposit settlement.
- `tests/tdd/`: five ticket-02 scenarios, index entries and updated ticket-01 direct-settlement expectation.
- `changelog.md`, `dev/changelog.md`, `dev/why/payments.md`, `dev/why/index.md`, `dev/progress-tracker/spec-06-ticket-02.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Final Payment, top-up and Revision fee settlement reuse the receipt and atomic settlement path and apply their own consequences such as rewards, release queueing and confirmation.
- Unmatched or conflicting receipts are quarantined and uncertain approved charges remain pending for reconciliation in later spec-06 tickets.
- Refunds use the preserved receipt funding and evidence for source-matched reversal in later specs.
