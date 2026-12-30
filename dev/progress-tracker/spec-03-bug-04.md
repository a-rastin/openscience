# Spec-03 / Bug-04: Financial immutability is incompletely enforced

[Bug-04](../code-review/spec-03/bug-04.md) · [Spec-03](../specs/spec-03.md)

**Status:** fixed

## What changed

- Added PostgreSQL and SQLite database triggers that reject any Quote update or deletion, closing the `QuerySet.update()`, `bulk_update()` and delete write paths that bypassed the model `save()` override. (`quotes/migrations/0003_quote_immutability_triggers.py`)
- Added PostgreSQL and SQLite database triggers that reject Payment Obligation term changes (`id`, `quote_id`, `kind`, `amount`, `created_at`) and deletion while still allowing `status` transitions through instance saves and queryset updates. (`payments/migrations/0005_paymentobligation_immutability_triggers.py`)
- Added the bug-04 scenario covering queryset updates, bulk updates, deletions and mutable obligation status, and indexed it in the TDD test list. (`tests/tdd/spec03-bug04-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec03-bug04-test01.py` — Quotes reject `QuerySet.update()`, `bulk_update()` and delete; Payment Obligations reject financial updates, bulk updates and delete while status remains updateable.

Verified: targeted pytest `3 passed`; full pytest suite `60 passed`. Implementation history has failing-test and passing-implementation commits (`42255b7`, `64ce7f5`).

## Files and areas touched

- `quotes/migrations/0003_quote_immutability_triggers.py`: database triggers rejecting Quote updates and deletions.
- `payments/migrations/0005_paymentobligation_immutability_triggers.py`: database triggers rejecting Payment Obligation term changes and deletions while allowing status changes.
- `tests/tdd/`: bug-04 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-bug-04.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
