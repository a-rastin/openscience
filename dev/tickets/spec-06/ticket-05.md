# Ticket-05: Settle Final Payment and queue release

[Spec-06 · Telegram Stars checkout and settlement](../../specs/spec-06.md)

## What to build

Let a Customer settle Final Payment on a ready Order through the existing checkout flow. Record any Referral Reward and enqueue release in the same settlement transaction. Exercise readiness with a ready Order and release target fixture until [Spec-09](../../specs/spec-09.md) supplies the Manager readiness action and file delivery. Use the persisted attribution for the reward. [Spec-07](../../specs/spec-07.md) covers invitation management and graph rules.

## Files that change

- Final Payment checkout, Order transition, Referral Reward and Wallet grant integration
- Release outbox and Final Payment scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md), [Spec-02 Ticket-05](../spec-02/ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario starting Final Payment for a ready Order through private HTTP against isolated PostgreSQL.

- [ ] An Order awaiting review or accepted without readiness cannot start Final Payment. The owning Customer of a ready Order can start the fixed installment and see the funding breakdown. Current catalog prices cannot change the obligation.
- [ ] A verified XTR remainder or a fully credit-funded installment settles the obligation, spends any allocated credit, moves the Order to paid awaiting delivery and writes one version-bound release request. A fully covered Final Payment sends no invoice.
- [ ] For an attributed Customer, settle two Orders, one wholly from credit and one with an external remainder. Record one 100-Star Referral Reward per Order, each linked to its settlement and the inviter’s Wallet grant. An unattributed Order settles with no reward.
- [ ] Race and replay settlement across retry keys. Verify one settlement, at most one reward and one release request per Order. A failure writing the reward or release request rolls back settlement and its other effects.
- [ ] A verified success can settle after membership lapses and leave release queued. The queued request is pending work and does not record a file send or start the free Revision period. File release requires the fresh access check in [Spec-09](../../specs/spec-09.md).
