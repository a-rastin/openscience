# Spec-03 / Bug-01: Incorrect deposit status before payment

[Bug-01](../code-review/spec-03/bug-01.md) · [Spec-03](../specs/spec-03.md)

**Status:** fixed

## What changed

- `order_detail()` now treats `awaiting_selection` as an unpaid Deposit state alongside `intake` and `awaiting_deposit`, so Orders with a presented Price Offer but no selection show `پیش‌پرداخت: پرداخت‌نشده`. (`orders/services.py`)
- Added the bug-01 scenario covering both `awaiting_selection` and `awaiting_deposit` Orders and indexed it in the TDD test list. (`tests/tdd/spec03-bug01-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec03-bug01-test01.py` — Orders awaiting selection or deposit show the Deposit as unpaid while the Final Payment stays unpaid.

Verified: targeted pytest `2 passed`; full pytest suite `51 passed`. Implementation history has failing-test and passing-implementation commits (`ad9aabf`, `dd0d453`).

## Files and areas touched

- `orders/services.py`: include `awaiting_selection` in the unpaid Deposit state set in `order_detail()`.
- `tests/tdd/`: bug-01 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-bug-01.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- Derive payment status directly from committed payment obligations instead of Order state checks.
