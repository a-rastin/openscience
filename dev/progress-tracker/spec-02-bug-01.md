# Spec-02 / Bug-01: Refunds can be repeated after worker crashes

[Bug-01](../code-review/spec-02/bug-01.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- Added durable per-portion `in_flight` status to `RefundPortion` with migration `0007_refundportion_in_flight`. (`outbox/models.py`, `outbox/migrations/0007_refundportion_in_flight.py`)
- The worker now persists `in_flight` under claim-token fencing before calling Telegram `refund_stars`, returning without acting when the claim was lost, and existing confirmed/ambiguous/failure outcome paths transition the portion accordingly. (`outbox/worker.py`)
- An expired claim that recovers an unresolved `in_flight` portion now enters reconciliation as `uncertain` without another Telegram call. (`outbox/worker.py`)
- Added bug-01 scenarios covering durable pre-call in-flight persistence and reconciliation of an expired in-flight claim. (`tests/tdd/spec02-bug01-test01.py`, `tests/tdd/spec02-bug01-test02.py`, `tests/tdd/index.md`)
- Recorded the new scenarios and fix in the project changelog under Unreleased. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug01-test01.py` — Refund portion is durably in flight before the Telegram refund call.
- `tests/tdd/spec02-bug01-test02.py` — An expired claim with an in-flight refund enters reconciliation without another Telegram call.

Verified: full pytest suite `26 passed`; targeted Vitest refund/uncertain scenarios (`tests/tdd/spec02-ticket06-test06.test.ts`, `tests/tdd/spec02-ticket07-test04.test.ts`, `tests/tdd/spec02-ticket07-test05.test.ts`) passed. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `outbox/`: `RefundPortion` in-flight status and migration, claim-token fenced in-flight persistence, and expired-claim reconciliation.
- `tests/tdd/`: bug-01 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-01.md`: changelog entries and bug progress record.

## Follow-ups (later tickets)

- Add a Manager reconciliation UI or workflow that records refund evidence through `record_refund_evidence` rather than only viewing unresolved portions.
- Commit `document_mirror`, `file_release` and `refund` obligations from their owning workflows.
