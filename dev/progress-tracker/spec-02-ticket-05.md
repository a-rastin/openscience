# Spec-02 / Ticket-05: Commit and dispatch background work

[Ticket-05](../tickets/spec-02/ticket-05.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Added the `OutboxWork` model and initial migration with four work types (`notification`, `document_mirror`, `file_release`, `refund`), a unique effect key, target version, JSON payload, attempt count, next retry time, lease and completion timestamps, and a due-work index, plus an injectable clock file for controlled-time tests. (`outbox/models.py`, `outbox/migrations/0001_initial.py`, `outbox/clock.py`, `openscience/settings.py`)
- Added `commit_obligation` to validate work type, effect key and target version and return the existing row when the same effect key is committed again, so repeated obligations never create a second row. (`outbox/services.py`)
- Title edits now commit a Persian notification obligation in the Order mutation transaction and return its work ID in `pending_work_ids`; rollback leaves neither the edit nor the outbox row, and replaying the committed retry key returns the same pending work ID. (`access/views.py`, `tests/tdd/spec02-ticket02-test09.py`)
- Added due-work dispatch that leases uncompleted rows whose next retry time is due and whose lease is absent or expired using `select_for_update(skip_locked=True)`, releases leases for rows not accepted by the queue, and enqueues only integer work IDs to Celery through Valkey, with a `dispatch_outbox` management command. (`outbox/dispatch.py`, `outbox/adapters.py`, `outbox/management/commands/dispatch_outbox.py`)
- Added a worker and `outbox.process` Celery task that loads a committed notification obligation by ID, sends the payload through a Telegram adapter, and records attempt count, completion time and cleared lease under a row lock; the private HTTP caller never waits for Telegram. (`outbox/worker.py`, `outbox/telegram.py`, `outbox/tasks.py`)
- Added isolated outbox harness controls for the controlled clock, fake Valkey queue outage/recovery, delayed Telegram sendMessage, and subprocess runner for examples, dispatch and worker execution. (`tests/harness/global-setup.ts`, `tests/harness/outbox.ts`, `tests/harness/outbox_runner.py`, `tests/harness/state.ts`)
- Recorded rationale for transactional obligation commits with unique effect keys and for skip-locked leasing, ID-only dispatch and worker-side delivery. (`dev/why/outbox.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket05-test01.test.ts` — Each of the four work types commits one durable row with effect key, target version, zero attempts, due retry time and null lease/completion; a repeated effect key returns the same row, and a rolled-back transaction leaves neither the Order change nor an outbox row.
- `tests/tdd/spec02-ticket05-test02.test.ts` — A title edit commits a notification obligation linked to the edited version, returns its ID in `pending_work_ids`, and an identical retry returns the same ID without creating a second row.
- `tests/tdd/spec02-ticket05-test03.test.ts` — With Valkey unavailable, the title edit and pending outbox row remain committed; after recovery a dispatcher leases the row until the controlled lease expiry and enqueues its ID without repeating the request.
- `tests/tdd/spec02-ticket05-test04.test.ts` — Two concurrent dispatchers lease one due row exactly once while future, completed and actively leased rows stay unleased and unqueued, and the queue receives only `{work_id}` without private document bytes or payment secrets.
- `tests/tdd/spec02-ticket05-test05.test.ts` — The title-edit request returns before a delayed Telegram send completes; dispatch enqueues only the work ID, and the worker loads the committed notification, sends the Persian message to the Customer's Telegram chat, and records one attempt with completion time and cleared lease.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior. Full suite verification: 54 Vitest files passed and 21 pytest tests passed.

## Files and areas touched

- `outbox/`: outbox model and migration, obligation service, clock, dispatcher, Celery/Valkey adapter, worker, Telegram adapter, Celery task, and dispatch command.
- `access/views.py`: title edits commit notification work in the same transaction and return its pending work ID.
- `openscience/settings.py`, `pyproject.toml`: outbox app, lease/broker settings, and Celery/Redis dependencies.
- `tests/harness/`, `tests/tdd/`: isolated outbox harness controls, five ticket-05 scenarios, index entries, and updated ticket-02 rollback expectation.
- `dev/why/`: transactional outbox and dispatch/worker rationale entries plus index update.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-05.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Commit `document_mirror`, `file_release` and `refund` obligations from their owning workflows and teach the worker to process those work types.
- Add retry scheduling, backoff and failure recording for worker attempts, plus broker/worker operational configuration.
