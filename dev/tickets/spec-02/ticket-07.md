# Ticket-07: Handle retry exhaustion and uncertain refunds

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Distinguish retryable failures from financial outcomes that need reconciliation. Show Managers exhausted work and uncertain refunds through Unfold. Keep retry history tied to the effect key across Celery jobs.

## Files that change

- Worker retry scheduling, outbox failure and reconciliation state, Unfold work list
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: [Ticket-06](ticket-06.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Use a controlled clock and Telegram adapter. Exercise Manager visibility through Unfold with isolated refund examples.

- [ ] When Telegram requests a 30-second delay, dispatch nothing for that effect at 29 seconds. It becomes eligible at 30 seconds unless another restriction still applies.
- [ ] Successive temporary failures increase the retry delay and persist the attempt count across restarts. A later success records the outcome and stops retries.
- [ ] At the configured attempt limit, automatic dispatch stops. A Manager can identify the exhausted effect, target, attempt count and safe failure reason in Unfold.
- [ ] Simulate a refund timeout after Telegram may have acted. The Manager sees the unresolved portion for reconciliation. Lease expiry, restart and a new job ID cannot cause a second refund.
- [ ] Evidence of a completed refund closes that portion without another call. Only a confirmed unsuccessful outcome permits retry of that portion. Completed portions remain untouched.
