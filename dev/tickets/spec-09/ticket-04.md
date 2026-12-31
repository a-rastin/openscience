# Ticket-04: Mark original files ready

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Connect an accepted Order’s complete original archive to [Final Payment](../spec-06/ticket-05.md). Make the required Persian notice and payment action available together. Leave revised file completion to [Spec-10](../../specs/spec-10.md).

## Files that change

- Manager readiness action, Delivery, Orders history, Payments, notification outbox and Audit
- Readiness, notification and settlement scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario using a Manager session and the Customer’s private HTTP interface. Before readiness, deny Final Payment and release. Reject an unavailable archive, a stale version and an unauthorized action without changing the Order.
- [ ] Fail the private channel mirror. Mark the complete original ready and verify the owner sees the Persian ready status and can pay the fixed Quote balance. Queue exactly one required Persian notice even with optional notifications disabled.
- [ ] Commit the Order transition, payment eligibility, notice request and Manager audit entry together. Force a notice enqueue failure and verify rollback. A later Telegram outage leaves the committed notice retryable. Concurrent or repeated readiness actions cannot duplicate it.
- [ ] Verify readiness, notice receipt and checkout approval alone never release bytes or start Revision eligibility. Settle through Stars and Wallet-only paths on separate Orders. Each settlement queues one release for the registered archive and version, even on replay.
- [ ] A revised archive cannot reopen Final Payment, trigger the original readiness notice or create another Referral Reward.
