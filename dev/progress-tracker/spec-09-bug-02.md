# Spec-09 / Bug-02: Worker crashes can cause duplicate paid deliveries

[Bug-02](../code-review/spec-09/bug-02.md) · [Spec-09](../specs/spec-09.md)

**Status:** fixed

## What changed

- Paid archive delivery created the `in_flight` attempt and sent the Telegram request inside the same transaction, so a worker crash after Telegram accepted the document rolled back the attempt and let a later worker resend it. Delivery now commits the authorized `in_flight` attempt before contacting Telegram, performs the external request outside the database transaction, and records confirmation or failure in a subsequent transaction under Order and attempt locks. (`orders/delivery.py`)
- A lost outcome keeps the attempt `in_flight` with no `DeliverySend`, timestamp or message ID, and the later recovery path converts abandoned in-flight attempts to `uncertain`, leaves release work uncertain and blocks ordinary retrieval from resending. Coordination with concurrent deletion and controlled resend still rechecks the locked Order, source attempt and `in_flight` state before recording a confirmation. (`orders/delivery.py`, `outbox/worker.py`)
- Added a process-termination pytest scenario that raises immediately after Telegram accepts the document, asserts the committed `in_flight` attempt and no delivery evidence, then verifies stale lease recovery marks the attempt and work uncertain without a second upload and retrieval returns pending. (`tests/tdd/spec09-bug02-test01.py`)

## Test evidence

- `tests/tdd/spec09-bug02-test01.py` — Terminating after Telegram accepts keeps one committed `in_flight` attempt with no `DeliverySend` and the Order awaiting delivery; recovery makes the attempt and work `uncertain` without resending, and retrieval refuses to send.

Targeted spec-09 delivery tests passed (18 tests, including the new bug-02 test). Full pytest suite: 170 passed and 4 failed (the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing test `57c1200`; passing fix `1748b04`.

## Files and areas touched

- `orders/delivery.py`: split attempt creation, external Telegram send and outcome recording into separate transactions under locks; keep concurrent resend and deletion checks.
- `tests/tdd/spec09-bug02-test01.py`: process-termination, stale-recovery and retrieval-blocking coverage.
- `changelog.md`, `dev/progress-tracker/spec-09-bug-02.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
