# Spec-02 / Ticket-06: Recover interrupted background work

[Ticket-06](../tickets/spec-02/ticket-06.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Extended `OutboxWork` with `status` (`pending`, `completed`, `uncertain`, `skipped`), `claim_token` and `outcome`, with migrations `0002_outboxwork_claim_token`, `0003_outboxwork_outcome` and `0004_outboxwork_status`; dispatch now leases only pending uncompleted rows and clears stale claim tokens. (`outbox/models.py`, `outbox/migrations/`, `outbox/dispatch.py`)
- Added expiring worker claims through `claim_work`, token-fenced `record_work_outcome`, `complete_work` requiring a stored outcome, and recovery that resumes from a saved outcome without another external call. (`outbox/worker.py`)
- Added worker delivery for `notification`, `file_release` and `refund` work through `TelegramAdapter.send_message`, `send_document` and `refund_stars`, and included `order_reference` in title-edit notification obligations. (`outbox/worker.py`, `outbox/telegram.py`, `access/views.py`)
- Worker now rechecks the Order's current version and, for file releases, release-eligible Order state and current channel membership before acting; obsolete, unauthorized and completed effects are skipped or ignored without sending a file. (`outbox/worker.py`)
- Ambiguous Telegram exceptions record `status="uncertain"` with an `uncertain` outcome, clear the lease and claim token, leave `completed_at` null and keep the work out of automatic dispatch; uncertain file releases leave Order state and Revision fields untouched and uncertain refunds are not replayed. (`outbox/worker.py`)
- Extended the isolated outbox harness with process start/kill, interrupted-worker and interrupted-after-outcome controls, delayed or dropped-after-act Telegram responses, file-send and refund captures, in-flight call tracking and a membership reset endpoint. (`tests/harness/outbox.ts`, `tests/harness/outbox_runner.py`, `tests/harness/global-setup.ts`)
- Recorded rationale for claim-token fencing with outcome-before-completion, pre-action eligibility rechecks and uncertain-outcome handling. (`dev/why/outbox.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket06-test01.test.ts` — After dispatch, a lost Valkey job is not re-dispatched before its 60-second lease expires; after expiry a new job queues the same work ID, and the worker sends the file once without a new business request.
- `tests/tdd/spec02-ticket06-test02.test.ts` — A worker killed while Telegram is in flight releases nothing; a competing delivery does not claim the due ID, pre-expiry delivery sends nothing, and after expiry a recovered delivery sends the edited title once.
- `tests/tdd/spec02-ticket06-test03.test.ts` — A slow worker whose lease expires cannot overwrite the newer completed outcome, attempt count or completion time recorded by the recovery worker.
- `tests/tdd/spec02-ticket06-test04.test.ts` — The worker skips an obsolete target version and a release after membership is revoked without sending a file, sends an eligible release once, and ignores a completed effect on later worker runs.
- `tests/tdd/spec02-ticket06-test05.test.ts` — A worker interrupted after recording a refund outcome but before completion leaves the outcome durable; after lease expiry recovery completes the row with the saved outcome and no second refund call.
- `tests/tdd/spec02-ticket06-test06.test.ts` — Dropped-after-act Telegram responses record uncertain status for release and refund work, leave release Order state and Revision fields untouched, and keep both effects out of automatic replay and later worker invocations.
- `tests/tdd/spec02-ticket06-test07.py` — Django recovery invariants: completion without an outcome raises, competing claims and stale tokens cannot overwrite a newer outcome, and recovery finishes a saved outcome without calling Telegram.

All seven scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior. Full suite verification: 60 Vitest files passed and 24 pytest tests passed.

## Files and areas touched

- `outbox/`: `OutboxWork` status/claim/outcome fields and migrations, dispatch status/claim filtering, worker claims, outcomes, eligibility checks, uncertain/skipped handling, and Telegram file-send and refund adapter methods.
- `access/views.py`: title-edit notification payload includes `order_reference` for worker eligibility checks.
- `tests/harness/`, `tests/tdd/`: interrupted-worker and Telegram failure controls, six ticket-06 Vitest scenarios, Django recovery invariants, and index entries.
- `dev/why/`: claim fencing, eligibility recheck and uncertain-outcome rationale entries plus index update.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-06.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Add retry scheduling, Telegram retry-delay handling, backoff, attempt-limit exhaustion and Manager visibility for exhausted work and uncertain refunds.
- Add reconciliation or controlled resend workflows for uncertain releases and refunds.
- Commit `document_mirror`, `file_release` and `refund` obligations from their owning workflows.
