# Spec-08 / Bug-01: Uncertain refunds can remain unresolved indefinitely

[Bug-01](../code-review/spec-08/bug-01.md) · [Spec-08](../specs/spec-08.md)

**Status:** fixed

## What changed

- The dispatcher only selected `pending` work, so a refund whose Telegram response timed out stayed `uncertain` and was never leased or verified again through the production dispatch cycle. Dispatch now also selects uncertain refund work, and `claim_work` allows claiming `uncertain` refund work under a lease without changing its status or resending a refund. (`outbox/dispatch.py`, `outbox/worker.py`)
- Uncertain refund verification now has its own scheduling state: `OutboxWork.verification_attempt_count` and the `OUTBOX_VERIFICATION_BACKOFF_SECONDS` setting drive exponential backoff (capped at 3600 seconds) independent of send retries. An uncertain outcome schedules the first verification, an inconclusive verification increments the count and schedules the next retry, and reconciliation releases its claim only after recording evidence or scheduling the next attempt. (`outbox/models.py`, `outbox/migrations/0010_outboxwork_verification_attempt_count.py`, `outbox/worker.py`, `openscience/settings.py`)
- Evidence writes during reconciliation now validate the active claim token and can hold the claim until reconciliation finishes, preventing stale or concurrent workers from completing or mutating the work. (`outbox/refunds.py`, `outbox/worker.py`)
- Added pytest regressions for production dispatch scheduling/leasing and independent verification backoff, added the PostgreSQL dispatcher-recovery scenario, and updated two existing outbox expectations because uncertain refunds are now dispatched for verification. (`tests/tdd/spec08-bug01-test01.py`, `tests/tdd/spec08-bug01-test02.test.ts`, `tests/tdd/index.md`, `tests/tdd/spec02-ticket06-test06.test.ts`, `tests/tdd/spec02-ticket07-test04.test.ts`)

## Test evidence

- `tests/tdd/spec08-bug01-test01.py` — A timed-out refund becomes uncertain with verification scheduled after the backoff delay, is not dispatched early, is leased and reconciled after the delay to completion and `refunded`, and inconclusive verification backs off exponentially while rejecting competing claims.
- `tests/tdd/spec08-bug01-test02.test.ts` — A mixed Deposit refund that times out after Telegram applies the charge recovers through the production dispatcher only after the verification backoff, reconciles via `getStarTransactions`, sends no second refund and marks the Deposit `refunded`.

Targeted pytest run: `2 passed`. Full pytest suite: `140 passed` with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. The PostgreSQL Vitest scenario could not run because PostgreSQL failed to start in this environment. Implementation history includes failing-test commit `cc322ea` and passing-fix commit `f271997`.

## Files and areas touched

- `outbox/dispatch.py`, `outbox/worker.py`: select and lease uncertain refund work for verification; schedule independent verification backoff and validate claims.
- `outbox/refunds.py`: claim-token validation and hold-claim evidence writes.
- `outbox/models.py`, `outbox/migrations/0010_outboxwork_verification_attempt_count.py`: persist verification attempt count.
- `openscience/settings.py`: configurable verification backoff.
- `tests/tdd/spec08-bug01-test01.py`, `tests/tdd/spec08-bug01-test02.test.ts`, `tests/tdd/index.md`: dispatcher scheduling, leasing and recovery regressions.
- `tests/tdd/spec02-ticket06-test06.test.ts`, `tests/tdd/spec02-ticket07-test04.test.ts`: expected uncertain refund dispatch queue.
- `changelog.md`, `dev/progress-tracker/spec-08-bug-01.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
