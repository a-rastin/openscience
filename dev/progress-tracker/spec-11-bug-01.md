# Spec-11 / Bug-01: Manual retry can duplicate a successfully sent notification

[Bug-01](../code-review/spec-11/bug-01.md) - [Spec-11](../specs/spec-11.md)

**Status:** fixed

## What changed

- A notification that failed once, then succeeded on automatic retry, could leave its work `pending` with a recorded `{"state": "succeeded"}` outcome if the worker crashed before completion committed. Because the attempt count and failure reason were still present, `notification_retry_conflict_reason` accepted a Manager manual retry, which cleared the outcome and retry state and allowed the notification to be sent again. Manual notification retry now rejects work whose recorded outcome has `state == "succeeded"` with `notification_completed`, so the dashboard returns 409 without creating a `ManagerAction`, and the saved outcome and attempts stay intact; normal lease-expiry recovery still completes the work from the saved outcome without another Telegram send. (`outbox/notifications.py`)
- Added regressions covering a transient failure, an automatic retry that records a successful outcome before worker interruption, a rejected Manager manual retry preserving the outcome and attempts, and lease-expiry completion recovering without another send. (`tests/tdd/spec11-bug01-test01.py`, `tests/tdd/spec11-bug01-test01.test.ts`)

## Test evidence

- `tests/tdd/spec11-bug01-test01.py` - After a failed attempt and a successful automatic retry interrupted before completion, the Manager retry endpoint returns 409 with no new `ManagerAction` or `NotificationAttempt`, the recorded successful outcome remains, and lease-expiry recovery completes the work with no external Telegram call.

Targeted run: `python -m pytest -q tests/tdd/spec11-bug01-test01.py` passed (1 test). Full pytest suite: 267 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py check --settings=openscience.test_settings` passed and `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. The PostgreSQL Vitest scenario could not run because Docker is unavailable in this environment. Implementation history: failing test `fc42dba`; passing fix `06737b6`.

## Files and areas touched

- `outbox/notifications.py`: reject manual retry when a successful outcome is already recorded.
- `tests/tdd/spec11-bug01-test01.py`, `tests/tdd/spec11-bug01-test01.test.ts`: regression coverage for rejected retry and normal completion recovery.
- `tests/tdd/index.md`: test index entry.
- `changelog.md`, `dev/progress-tracker/spec-11-bug-01.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
