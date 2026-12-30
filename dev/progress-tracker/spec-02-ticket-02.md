# Spec-02 / Ticket-02: Make mutations safe to retry

[Ticket-02](../tickets/spec-02/ticket-02.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Added the `MutationRetry` model and migration `0005_mutationretry` with a unique `(customer, action, retry_key)` constraint storing input (`reference`, last seen `version`, `title`), committed result, result status and pending work IDs. (`access/models.py`, `access/migrations/0005_mutationretry.py`)
- Required a retry key on private title edits from `Idempotency-Key`, `X-Retry-Key` or `retry_key`, returning 400 `missing_retry_key` or `invalid_retry_key` without a write. Identical retries replay the stored result including `pending_work_ids`, changed input under the same key returns 409 `retry_key_conflict`, and concurrent unique-key races resolve to replay or conflict. The Order update and retry record commit together so rollback leaves no retry result and permits retry. (`access/views.py`)
- Rechecked private-chat and channel membership before replaying completed inbox results, keeping the payment, refund and pre-checkout bypasses. (`access/inbox.py`)
- Derived a stable `Idempotency-Key` per Telegram update in `HttpBackend`, passing `retry_key` from the handler only when the backend signature accepts it so older fake backends still work. (`bot/backend.py`, `bot/handlers.py`)
- Added isolated pytest settings with SQLite for Django transaction tests and listed it in pytest configuration. (`openscience/test_settings.py`, `pyproject.toml`)
- Recorded rationale for bound retry records, replay access rechecks and stable bot retry keys. (`dev/why/retries.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket02-test01.test.ts` — A title edit without a retry key returns 400 and leaves the Order unchanged.
- `tests/tdd/spec02-ticket02-test02.test.ts` — Retrying a committed version 4 title edit after a dropped response returns the version 5 result with the same pending work IDs.
- `tests/tdd/spec02-ticket02-test03.test.ts` — Two simultaneous identical title edits commit one change and return the same result.
- `tests/tdd/spec02-ticket02-test04.test.ts` — Rolling back a failed title edit leaves no successful retry result and permits a retry.
- `tests/tdd/spec02-ticket02-test05.test.ts` — Changing the title, target or submitted version under the same key returns 409 without a write.
- `tests/tdd/spec02-ticket02-test06.test.ts` — Another actor or action cannot replay the original retry result.
- `tests/tdd/spec02-ticket02-test07.test.ts` — A Customer who loses access cannot retrieve an earlier Order response by replaying its retry key.
- `tests/tdd/spec02-ticket02-test10.test.ts` — Simultaneous changed-input requests under one retry key return one success and one 409 without a second write.
- `tests/tdd/spec02-ticket02-test08.py` — The bot retains the same retry key and input across retries of one Telegram update.
- `tests/tdd/spec02-ticket02-test09.py` — A Django transaction rolls back the title edit and retry record together before allowing retry.

All ten scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `access/`: `MutationRetry` model and migration, retry key extraction, replay and conflict handling, transactional rollback behavior, and access rechecks on inbox replays.
- `bot/`: stable per-update retry key in `HttpBackend` and signature-safe `retry_key` forwarding in handlers.
- `openscience/test_settings.py`, `pyproject.toml`: SQLite Django test settings for transaction tests.
- `tests/tdd/`: ten ticket-02 scenarios and index entries.
- `dev/why/`: retry rationale records and index update.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-02.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Populate `pending_work_ids` and commit outbox work alongside mutations once notification, mirror, release and refund dispatch is implemented.
- Apply retry-key binding to additional mutating actions as they move to the shared mutation handling seam.
- Enforce independent financial uniqueness across different retry keys as payment and refund actions are added.
