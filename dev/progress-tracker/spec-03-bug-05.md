# Spec-03 / Bug-05: Integer overflow in Rush pricing

[Bug-05](../code-review/spec-03/bug-05.md) · [Spec-03](../specs/spec-03.md)

**Status:** fixed

## What changed

- Added a `MAX_RATE_TOTAL_STARS` limit of 10,000 Stars and validation that rejects `base_price + rush_surcharge` above it before any Rate update or Manager action is written. (`catalog/models.py`, `catalog/services.py`)
- Added the `catalog_rate_rush_total_within_telegram_stars_limit` database CheckConstraint so bulk writes cannot persist a combined Rush total above the Telegram Stars limit. (`catalog/models.py`, `catalog/migrations/0004_rate_rush_total_within_stars_limit.py`)
- Added the bug-05 scenario covering service validation, unchanged terms and history, a boundary-valid update, and database rejection of an overflowing update, and indexed it in the TDD test list. (`tests/tdd/spec03-bug05-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec03-bug05-test01.py` — Rate validation rejects combined Rush totals above 10,000 Stars without changing terms or history, the boundary total of 10,000 Stars succeeds, and the database rejects an overflowing queryset update.

Verified: targeted pytest `2 passed`; full pytest suite `62 passed`. Implementation history has failing-test and passing-implementation commits (`285d593`, `9bc85c1`).

## Files and areas touched

- `catalog/models.py`: add the 10,000-Star combined total limit and Rate CheckConstraint.
- `catalog/services.py`: reject combined Rush totals above the limit in `validate_rate_terms()`.
- `catalog/migrations/0004_rate_rush_total_within_stars_limit.py`: database constraint enforcing the combined total limit.
- `tests/tdd/`: bug-05 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-bug-05.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
