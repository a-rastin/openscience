# Ticket-02: Mirror documents to the staff channel

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Queue a separate private channel copy whenever a document becomes available. Use [durable background work](../spec-02/ticket-05.md) and give Managers a way to inspect and retry failed copies independently of Customer delivery.

## Files that change

- Delivery mirror records, outbox worker, Telegram adapter and Manager retry view
- Private channel copying and retry scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario that accepts a Customer upload with the worker stopped. Observe one pending mirror for the document version and continued intake. Roll back registration and verify no copy is dispatched.
- [ ] Run the worker after the Order advances. Send the exact validated bytes to the configured staff-only channel. Keep identifying details, research content, private paths and payment data out of captions and logs. Record the channel and message ID against the correct document version.
- [ ] Replay completed work and verify no second send. Register a second document on the same Order and verify it gets a distinct copy. A mirror never counts as Customer delivery or starts Revision eligibility.
- [ ] Simulate a transient Telegram failure and [exhaust retries](../spec-02/ticket-07.md). Keep the private document available and show the failed copy to the Manager. Deny unauthorized retries. Audit a Manager retry and record the successful reference without repeating completed copies.
- [ ] Recheck availability before copying. A quarantined or withdrawn document produces no outgoing bytes. Confirm that a failed mirror leaves the Order eligible to continue fulfillment.
