# Spec-09 / Bug-03: Unconfirmed staff-channel copies can be reported as deleted

[Bug-03](../code-review/spec-09/bug-03.md) · [Spec-09](../specs/spec-09.md)

**Status:** fixed

## What changed

- Deleting a document cancelled every unfinished work item and treated a mirror without a Telegram `message_id` as "deleted before copy", so an uncertain or in-flight staff-channel upload could be reported as removed while a private copy remained in the channel. Cancellation now leaves uncertain `document_mirror` work intact, and deletion records an explicit unresolved channel-copy cleanup task carrying the channel, failure reason, outcome and mirror work reference. (`orders/retention.py`)
- Channel-copy status now reports `unresolved copy` before deletion and `unresolved removal` after deletion for uncertain mirrors, and cleanup refuses to treat an unresolved channel task as complete or call Telegram without a message ID, keeping retry and dashboard status visibly unresolved. Reconciliation attaches a discovered message ID to the existing unresolved task instead of creating a second task. (`orders/retention.py`)
- A late uncertain outcome reported after mirror work was skipped for document deletion records or updates the unresolved channel-copy task for that document, and recovery export, reapply and issue checks preserve and verify unresolved channel copies. (`outbox/worker.py`, `orders/recovery.py`)
- Added a pytest regression that deletes a document with an uncertain mirror and verifies preserved uncertain work, unresolved cleanup task and status, blocked retry and cleanup completion, dashboard display, and recovery export/reapply. (`tests/tdd/spec09-bug03-test01.py`)

## Test evidence

- `tests/tdd/spec09-bug03-test01.py` — Deleting a document with an uncertain staff-channel mirror keeps the work uncertain, creates an unresolved channel-copy task with no message ID, reports `unresolved removal`, keeps cleanup incomplete across retry and dashboard views, and preserves the unresolved task through recovery export and reapply.

Targeted spec-09 tests passed (including `tests/tdd/spec09-bug03-test01.py`). Full pytest suite: 171 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing test `e2f547a`; passing fix `2d6462e`.

## Files and areas touched

- `orders/retention.py`: preserve uncertain mirror work and record unresolved channel-copy tasks through deletion, status, cleanup retry and reconciliation.
- `outbox/worker.py`: record a late uncertain outcome for a deleted-document mirror as an unresolved channel copy.
- `orders/recovery.py`: export, reapply and verify unresolved channel copies without claiming cleanup completeness.
- `tests/tdd/spec09-bug03-test01.py`: uncertain-mirror deletion, cleanup blocking, dashboard display and recovery coverage.
- `changelog.md`, `dev/progress-tracker/spec-09-bug-03.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
