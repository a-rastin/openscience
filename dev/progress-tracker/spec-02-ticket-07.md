# Spec-02 / Ticket-07: Handle retry exhaustion and uncertain refunds

[Ticket-07](../tickets/spec-02/ticket-07.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Added attempt-limited retry scheduling for non-ambiguous Telegram failures: `TelegramAdapter` reports status and positive 429 `retry_after`, the worker persists `attempt_count`, stable `failure_reason` and `next_retry_at`, honors Telegram's delay exactly or applies exponential backoff from `OUTBOX_RETRY_BACKOFF_SECONDS` capped at one hour, and marks work `exhausted` at `OUTBOX_MAX_ATTEMPTS`. (`outbox/telegram.py`, `outbox/worker.py`, `outbox/models.py`, `outbox/migrations/0005_outboxwork_failure_reason_and_exhausted.py`, `openscience/settings.py`)
- Registered read-only Unfold admin lists for `OutboxWork` and `RefundPortion` showing effect key, work type, status, target reference, target version, attempt count, safe failure reason and unresolved refund portions, with Unfold, Django admin and session middleware configured. (`outbox/admin.py`, `openscience/settings.py`, `openscience/urls.py`, `pyproject.toml`, `uv.lock`)
- Added `RefundPortion` with migration `0006_refundportion` and per-portion processing so ambiguous refund timeouts mark only the unresolved portion uncertain, completed portions keep their evidence and are never called again, and `record_refund_evidence` closes completed evidence, keeps partially uncertain work uncertain, or reopens only a confirmed-unsuccessful portion for retry. (`outbox/models.py`, `outbox/migrations/0006_refundportion.py`, `outbox/refunds.py`, `outbox/worker.py`)
- Extended the isolated outbox harness with Telegram `rate_limit`, `server_error` and `sequence` modes and `refund-evidence` / `manager-session` runner commands. (`tests/harness/global-setup.ts`, `tests/harness/state.ts`, `tests/harness/outbox.ts`, `tests/harness/outbox_runner.py`)
- Recorded rationale for persisted retry/exhaustion scheduling, per-portion refund reconciliation and read-only Manager visibility. (`dev/why/outbox.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket07-test01.test.ts` — Telegram retry delay holds dispatch at 29 seconds and makes the effect eligible at 30 seconds.
- `tests/tdd/spec02-ticket07-test02.test.ts` — Successive temporary failures increase retry delay across restarts and a later success stops retries.
- `tests/tdd/spec02-ticket07-test03.test.ts` — Attempt-limit exhaustion stops automatic dispatch and shows the safe failure in Unfold.
- `tests/tdd/spec02-ticket07-test04.test.ts` — A refund timeout leaves its unresolved portion for reconciliation and lease expiry or restart cannot refund twice.
- `tests/tdd/spec02-ticket07-test05.test.ts` — Refund evidence closes completed portions without another call and only confirmed failure reopens an unresolved portion.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior. Full suite verification: 65 Vitest files passed and 24 pytest tests passed.

## Files and areas touched

- `outbox/`: `OutboxWork` failure reason/exhausted state, `RefundPortion` model and migration, retry scheduling, claim-token updates on retry/uncertain, per-portion refund reconciliation and Unfold admin.
- `openscience/`: Unfold admin/session configuration, `OUTBOX_RETRY_BACKOFF_SECONDS` and `OUTBOX_MAX_ATTEMPTS` settings, admin URL.
- `tests/harness/`, `tests/tdd/`: Telegram rate-limit/server-error/sequence controls, refund-evidence and Manager-session runner commands, five ticket-07 scenarios and index entries.
- `dev/why/`: retry/exhaustion, refund-portion reconciliation and read-only Manager visibility rationale plus index update.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-07.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Add a Manager reconciliation UI or workflow that records refund evidence through `record_refund_evidence` rather than only viewing unresolved portions.
- Commit `document_mirror`, `file_release` and `refund` obligations from their owning workflows.
