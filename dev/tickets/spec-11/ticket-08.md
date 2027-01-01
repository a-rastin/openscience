# Ticket-08: Inspect and retry notifications

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Show the outcome of scheduled messages and readiness notices. Recover failures through [durable retries](../spec-02/ticket-07.md) using the original effect key.

## Files that change

- Notifications attempt history, Unfold retry actions, outbox workers and Audit
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-07](ticket-07.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a retry request for an already completed notice. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Follow a notice to its intended recipient, attempt times, outcome and next retry time or safe failure reason. Distinguish pending, failed and completed work without exposing tokens or message contents in logs.
- [ ] Simulate a transient Telegram failure and respect the retry delay. Surface exhausted work to a Manager. Retry a failed notice and retain both the failure and successful outcome without changing policy.
- [ ] Submit concurrent retry requests and replay completed work after worker restart. Verify a single successful send for the recovered effect and no additional send after recorded completion.
- [ ] Record the initiating Manager and correlation key for manual recovery. Confirm that retrying readiness changes neither installment state nor delivery evidence.
