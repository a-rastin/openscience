# Spec-10 / Bug-03: Settled revisions still display a payment button

[Bug-03](../code-review/spec-10/bug-03.md) · [Spec-10](../specs/spec-10.md)

**Status:** fixed

## What changed

- Paid Revision responses checked only `revision.eligibility == "paid"` when adding the fee payment button, but settled Revisions retain paid eligibility, so amending an already-paid Revision returned both awaiting-confirmation status and a checkout action. `_revision_result` now computes `needs_fee` from paid eligibility, `awaiting_fee` status and an unsettled `fee_settled_at`, and derives both `next_action` and payment-button visibility from that single condition so settled Revisions hide checkout while unpaid Revisions keep it. (`revisions/services.py`)
- Added a regression covering an unpaid paid Revision submission that shows the payment button, then amending it after settlement and opening Order history and detail, verifying the payment button is absent from all settled responses while status and `next_action` remain correct. (`tests/tdd/spec10-bug03-test01.py`)

## Test evidence

- `tests/tdd/spec10-bug03-test01.py` — A newly submitted paid Revision shows one payment button and `pay:revision_fee:<reference>`; after settlement, amendment, Order history and Order detail hide the payment button while the Revision remains `awaiting_confirmation` with `next_action` `await_confirmation`.

Targeted run: `python -m pytest -q tests/tdd/spec10-bug03-test01.py tests/tdd/spec10-bug02-test01.py tests/tdd/spec10-bug01-test01.py` passed (6 tests). Full pytest suite: 210 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing test `3d5b247`; passing fix `e9647d6`.

## Files and areas touched

- `revisions/services.py`: derive `next_action` and payment-button visibility from one `needs_fee` condition requiring unsettled payment.
- `tests/tdd/spec10-bug03-test01.py`: settled Revision payment-button regression coverage.
- `changelog.md`, `dev/progress-tracker/spec-10-bug-03.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
