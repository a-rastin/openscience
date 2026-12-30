# Spec-06 / Ticket-03: Surface payment evidence for reconciliation

[Ticket-03](../tickets/spec-06/ticket-03.md) · [Spec-06](../specs/spec-06.md)

**Status:** implemented

## What changed

- Added `PaymentAttempt` status `pending` and updated the partial active-attempt uniqueness constraint in migration `0009_paymentreconciliationcase` to cover both `active` and `pending`, so an uncertain approved attempt retains its reservation and blocks cancellation, expiry and replacement checkout. Added `PaymentReconciliationCase` with kinds `attempt_uncertain`, `unmatched_payment` and `conflicting_payment`, reasons for missing charge ID, payload/payer/amount/currency mismatch, charge conflict and already-settled obligation, unique evidence fingerprint, pending/resolved status and `resolved_at`. (`payments/models.py`, `payments/migrations/0009_paymentreconciliationcase.py`)
- Added `payments/services.py` helpers including `mark_attempt_uncertainty` and fingerprint/case recording; `handle_successful_payment` now quarantines unmatched or conflicting evidence with no second financial effect, preserves accepted receipts, settles pending attempts, and resolves matching pending `attempt_uncertain` cases once. (`payments/services.py`)
- Added read-only Unfold admin for `PaymentObligation`, `PaymentAttempt`, `PaymentReceipt` and `PaymentReconciliationCase` showing references and reasons without mutation controls. (`payments/admin.py`)
- Added the `payment-uncertain` harness runner command and four spec-06 ticket-03 scenarios with `tests/tdd/index.md` entries. (`tests/harness/outbox_runner.py`, `tests/tdd/`)

## Test evidence

- `tests/tdd/spec06-ticket03-test01.test.ts` — An uncertain approved attempt stays pending across restart and shows its reason and references in the Manager dashboard while retaining the reservation and rejecting cancellation, expiry and replacement checkout.
- `tests/tdd/spec06-ticket03-test02.test.ts` — Unmatched successful payment evidence records pending reconciliation cases independently of membership without receipts, spends or settlement changes, and identical replays add no duplicate case.
- `tests/tdd/spec06-ticket03-test03.test.ts` — Conflicting payment evidence preserves the accepted receipt and settled obligation while separate conflicts create distinct cases without a second spend or settlement.
- `tests/tdd/spec06-ticket03-test04.test.ts` — Later verified success settles a pending attempt once, resolves its matching case and preserves unresolved conflicts while Manager views remain read-only with no manual settlement or retry control.

Targeted new tests passed. Full Vitest suite: `164 passed`, with one unrelated pre-existing failure in `tests/tdd/spec04-ticket09-test05.test.ts` (catalog price mismatch). Full pytest suite: `112 passed`. `makemigrations --check --dry-run` reported no changes. Implementation history includes commits `11c6be9`, `44313cf`, `452a9d2`, `c8fea08`, `49a573f`, `5255077`, `fcc24a5`, `396f090` and `c2a82bc`.

## Files and areas touched

- `payments/models.py`, `payments/migrations/0009_paymentreconciliationcase.py`: pending attempt status, active-attempt constraint, reconciliation case model and migration.
- `payments/services.py`: uncertainty marking, case recording and fingerprint deduplication, unmatched and conflicting evidence handling, pending settlement and case resolution.
- `payments/admin.py`: read-only Unfold admin lists for obligations, attempts, receipts and reconciliation cases.
- `tests/harness/outbox_runner.py`, `tests/tdd/`: `payment-uncertain` runner command, four ticket-03 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/payments.md`, `dev/why/index.md`, `dev/progress-tracker/spec-06-ticket-03.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Final Payment, top-up and Revision fee settlement reuse pending attempts and reconciliation cases with their own consequences.
- A controlled Manager workflow for recording verified reconciliation evidence remains future work; current views are read-only.
- Refunds use preserved receipt evidence and reconciliation history for source-matched reversal in later specs.
