# Spec-02 / Bug-04: Workers bypass persisted retry deadlines

[Bug-04](../code-review/spec-02/bug-04.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- Worker claims now reject work whose persisted `next_retry_at` is after the claim time inside the locked transaction, returning no lease and leaving the work unchanged. (`outbox/worker.py`)
- Dispatch and worker now independently enforce retry eligibility, so delayed or duplicate Celery messages cannot execute work before its retry deadline. (`outbox/worker.py`)
- Added bug-04 scenarios covering claim rejection before the retry deadline and delayed-message execution waiting until due, and indexed them in the TDD test list. (`tests/tdd/spec02-bug04-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug04-test01.py` — Worker rejects a claim before the persisted retry deadline and claims once due.
- `tests/tdd/spec02-bug04-test01.py` — A delayed Celery message cannot execute work before the retry deadline and completes it when due.

Verified: targeted pytest `2 passed`; full pytest suite `29 passed`. Implementation history has failing-test and passing-implementation commits.

## Files and areas touched

- `outbox/worker.py`: retry-deadline eligibility check inside the locked claim transaction.
- `tests/tdd/`: bug-04 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-04.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
