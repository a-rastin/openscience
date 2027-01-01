# Spec-11 / Bug-02: Editing a scheduled notification leaves obsolete messages queued

[Bug-02](../code-review/spec-11/bug-02.md) - [Spec-11](../specs/spec-11.md)

**Status:** fixed

## What changed

- Accepted notification policy edits now supersede pending optional policy work in the same transaction. `_supersede_pending_policy_notifications` locks pending `notification:policy:` work older than the new policy version, marks it `skipped` with outcome reason `notification_policy_superseded`, records a skipped `NotificationAttempt`, clears its lease and claim token and completes it; work with an already-recorded `succeeded` outcome is left untouched, and completed history is not rewritten. New work is scheduled only for the current recipient set at the new policy version. (`outbox/notifications.py`)
- The outbox worker now checks the current `NotificationPolicy` version before sending optional policy notifications and skips stale versions with `notification_policy_superseded`, falling back to the work's `target_version` for older policy work and rejecting boolean or non-integer policy versions. (`outbox/worker.py`)
- Added regressions covering a pending scheduled notification edited to a corrected message and replacement recipient being superseded without delivery while only the current recipient receives the current message, and the worker skipping stale policy-version work (with a recorded skipped attempt) while delivering current-version work. (`tests/tdd/spec11-bug02-test01.py`, `tests/tdd/spec11-bug02-test01.test.ts`, `tests/tdd/spec11-bug02-test02.py`, `tests/tdd/spec11-bug02-test02.test.ts`)

## Test evidence

- `tests/tdd/spec11-bug02-test01.py` - Editing a pending policy supersedes the old work as `skipped` with `notification_policy_superseded`, preserves the completed timestamp, schedules no work for the removed recipient, and only the new recipient receives the corrected message.
- `tests/tdd/spec11-bug02-test02.py` - Worker skips stale policy-version work before sending, records a skipped attempt with `notification_policy_superseded`, and delivers current-version work.

Targeted run: `python -m pytest -q tests/tdd/spec11-bug02-test01.py tests/tdd/spec11-bug02-test02.py` passed (2 tests). Full pytest suite: 269 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py check --settings=openscience.test_settings` passed and `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment. Implementation history: failing tests `9efd3a1` and `15af60c`; passing fixes `938ac5f` and `673e07e`.

## Files and areas touched

- `outbox/notifications.py`: supersede older pending policy notifications on accepted policy edits while preserving recorded outcomes.
- `outbox/worker.py`: skip stale policy-version optional notifications before sending.
- `tests/tdd/spec11-bug02-test01.py`, `tests/tdd/spec11-bug02-test01.test.ts`, `tests/tdd/spec11-bug02-test02.py`, `tests/tdd/spec11-bug02-test02.test.ts`: regression coverage for policy-edit supersession and worker version eligibility.
- `tests/tdd/index.md`: test index entries.
- `changelog.md`, `dev/progress-tracker/spec-11-bug-02.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
