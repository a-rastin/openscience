# Ticket-04: Guarantee Referral Rewards across repeat Orders

[Spec-07 · Invitations and Referral Rewards](../../specs/spec-07.md)

## What to build

Follow a real invitation from Telegram entry through [Final Payment settlement](../spec-06/ticket-05.md) to the inviter’s Wallet and Persian statistics. Reuse the existing settlement transaction and ready Order fixtures. Use a repeated delivery fixture until [Spec-09](../../specs/spec-09.md) supplies redelivery.

## Files that change

- Referrals reward records, Payments settlement, Wallet grants and invitation statistics
- Repeat Order, replay and exclusion scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario using a personal link through private HTTP against isolated PostgreSQL. Establish attribution through authenticated entry before settling either Deposit.

- [ ] Settle two Orders for the same invited Customer, one Final Payment with an external Stars remainder and one entirely from Wallet credit. The direct inviter earns 100 Stars each time. Verify one invited Customer, two Referral Rewards, 200 Stars earned and a 200-Star increase in available Wallet credit.
- [ ] Each rewarded Order links exactly one Referral Reward to its settled Final Payment and a distinct grant in the inviter’s Wallet. An unattributed Order earns nothing. If the inviter was also invited, their own inviter earns nothing from these Orders.
- [ ] Race duplicate settlement requests and replay both settlements with fresh retry keys. Verify the same grants and unchanged totals. A failed reward write rolls back settlement and Wallet changes together. A successful retry grants credit once.
- [ ] Check the inviter’s reward count, earnings and Wallet after each of link opening, Deposit settlement, [Wallet top-up](../spec-06/ticket-04.md), [paid Revision](../spec-06/ticket-06.md) and redelivery. Each adds zero Referral Rewards and zero reward credit.
