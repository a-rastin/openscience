# Spec-02 / Bug-06: File release recipient ownership is not verified

[Bug-06](../code-review/spec-02/bug-06.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- File release now derives the Telegram recipient from the authoritative Order Customer instead of trusting the outbox payload, and rejects payload `telegram_id`/`user_id` values that are invalid or do not match the Customer. (`outbox/worker.py`)
- File release validates that the payload document reference is non-empty and belongs to a `FileReference` for the same Order before checking membership or sending anything. (`outbox/worker.py`)
- Release delivery reads the document from the validated Order payload and sends it only to `order.customer.telegram_id`, so mismatched or foreign documents are skipped as `release_ineligible`. (`outbox/worker.py`)
- Added the bug-06 scenario covering recipient mismatch, document owned by another Order, and successful delivery to the Order Customer, and indexed it in the TDD test list. (`tests/tdd/spec02-bug06-test01.py`, `tests/tdd/index.md`)
- Updated existing ticket-06 scenarios to create the Order `FileReference` rows required by the stricter release validation. (`tests/tdd/spec02-ticket06-test01.test.ts`, `tests/tdd/spec02-ticket06-test04.test.ts`, `tests/tdd/spec02-ticket06-test06.test.ts`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug06-test01.py` — A file release rejects a payload recipient that is not the Order Customer, rejects a document owned by another Order, and delivers the Order document to the Order Customer.

Verified: targeted pytest `3 passed`; full pytest suite `36 passed`; targeted ticket-06 Vitest files `4 passed`. Implementation history has failing-test and passing-implementation commits.

## Files and areas touched

- `outbox/worker.py`: recipient derivation from the Order Customer, payload recipient mismatch rejection, Order document ownership validation, and Order-bound document delivery.
- `tests/tdd/`: bug-06 scenario, index entry, and updated ticket-06 release fixtures.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-06.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
