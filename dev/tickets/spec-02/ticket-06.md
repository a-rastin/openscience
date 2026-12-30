# Ticket-06: Recover interrupted background work

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Recover work from PostgreSQL after queue loss or worker failure. Check the effect key, current target version, eligibility and prior outcome before acting. Preserve uncertainty when an external action may already have happened.

## Files that change

- Outbox lease recovery, worker adapters, durable outcome and completion records
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Use a controlled clock and Telegram adapter to interrupt work at each failure point. Supplement with Django transaction tests.

- [ ] Lose the Valkey job after dispatch. Before lease expiry no replacement runs. After expiry a new Celery job resumes the same effect without a new business request.
- [ ] Stop a worker before it acts and recover after expiry. Competing deliveries of the same due ID cannot both claim it. An expired worker cannot overwrite a newer outcome.
- [ ] Change the target version or revoke release eligibility before execution. The worker skips the obsolete or unauthorized action without sending a file. A completed effect is also skipped under a new Celery job ID.
- [ ] Interrupt after recording a successful outcome but before completion. Recovery uses the saved evidence to finish without another external call. No effect is marked complete without its outcome.
- [ ] Interrupt after Telegram may have acted but before evidence is durable. Record uncertainty. An unconfirmed release stays pending for controlled resend and starts no Revision period. An uncertain refund stays out of automatic replay.
