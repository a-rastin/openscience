# Spec-03 / Bug-02: A valid catalog price can break checkout

[Bug-02](../code-review/spec-03/bug-02.md) · [Spec-03](../specs/spec-03.md)

**Status:** fixed

## What changed

- Rate validation now rejects base prices below two Stars with `Base price must be at least 2 Stars`, preventing a 1-Star price that would yield a zero Final Payment and fail during selection. (`catalog/services.py`)
- Replaced the positive base price database constraint with `catalog_rate_base_price_at_least_two` and added the corresponding migration so direct database writes also require at least two Stars. (`catalog/models.py`, `catalog/migrations/0003_remove_rate_catalog_rate_base_price_positive_and_more.py`)
- Added the bug-02 scenario covering application validation and the database constraint, and indexed it in the TDD test list. (`tests/tdd/spec03-bug02-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec03-bug02-test01.py` — A 1-Star base price is rejected by `validate_rate_terms`/`update_rate` without changing the Rate or recording a ManagerAction, and is rejected by the database Rate constraint.

Verified: targeted pytest `2 passed`; full pytest suite `53 passed`. Implementation history has failing-test and passing-implementation commits (`77d0947`, `b75295e`).

## Files and areas touched

- `catalog/services.py`: require base price of at least two Stars in `validate_rate_terms()`.
- `catalog/models.py`, `catalog/migrations/0003_remove_rate_catalog_rate_base_price_positive_and_more.py`: replace the positive base price CheckConstraint with `catalog_rate_base_price_at_least_two`.
- `tests/tdd/`: bug-02 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-bug-02.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
