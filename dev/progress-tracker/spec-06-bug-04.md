# Spec-06 / Bug-04: Membership loss can permanently discard delivery work

[Bug-04](../code-review/spec-06/bug-04.md) · [Spec-06](../specs/spec-06.md)

**Status:** fixed

## What changed

- Release work whose recipient no longer passed channel membership was marked terminally `skipped` with a completion time, so a customer who paid, left the channel and rejoined could still receive no automatic delivery from the queued request. The worker now treats missing membership as recoverable: `WorkWaitingForMembership` moves the release to `waiting_for_membership` with reason `channel_membership_required`, clears the outcome and lease, and leaves `completed_at` empty. (`outbox/worker.py`)
- Added the `waiting_for_membership` status to `OutboxWork` and migration `0008_alter_outboxwork_status`. The worker now claims `waiting_for_membership` work by returning it to `pending` under the existing lease, and successful membership verification calls `reactivate_waiting_releases`, which reactivates only that Customer's waiting `file_release` rows as `pending` with a clear failure reason. The original effect key and payload are preserved, so rejoin delivers the original document once without creating a duplicate release. (`outbox/models.py`, `outbox/migrations/0008_alter_outboxwork_status.py`, `outbox/worker.py`, `outbox/services.py`, `access/membership.py`)
- Added the regression covering waiting on membership loss, reactivation on rejoin and delivery through the original release identity, and aligned the existing outbox eligibility scenario with the recoverable waiting state. (`tests/tdd/spec06-bug04-test01.py`, `tests/tdd/spec02-ticket06-test04.test.ts`)

## Test evidence

- `tests/tdd/spec06-bug04-test01.py` — A queued `file_release` for a Customer whose membership status is `left` sends no document and persists the same work ID and effect key as `waiting_for_membership` with no completion time or lease. After membership returns to `member` and verification runs, the work becomes `pending` with a cleared failure reason, is leased, delivers the original archive once and completes as `completed` with a single release record.
- `tests/tdd/spec02-ticket06-test04.test.ts` — Existing outbox eligibility scenario now expects revoked membership to leave work `waiting_for_membership` and uncompleted instead of `skipped`.

Targeted pytest run: `1 passed`. Implementation history includes failing-test commit `497c7b0` and passing-fix commit `7e55f13`.

## Files and areas touched

- `outbox/worker.py`: add `WorkWaitingForMembership`, record recoverable waiting state without completing work, and claim waiting work as pending.
- `outbox/models.py`, `outbox/migrations/0008_alter_outboxwork_status.py`: add the `waiting_for_membership` status.
- `outbox/services.py`: reactivate only the verifying Customer's waiting releases for the original effect key.
- `access/membership.py`: reactivate waiting releases when membership verification succeeds.
- `tests/tdd/spec06-bug04-test01.py`, `tests/tdd/spec02-ticket06-test04.test.ts`: membership-loss delivery regression and updated outbox eligibility expectation.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-06-bug-04.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
