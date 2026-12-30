# Ticket-03: Protect invitation attribution under concurrency

[Spec-07 · Invitations and Referral Rewards](../../specs/spec-07.md)

## What to build

Serialize invitation changes with each other and with [first Deposit settlement](../spec-06/ticket-02.md). Keep the first settlement cutoff when a Deposit is refunded. Use a completed refund fixture until [Spec-08](../../specs/spec-08.md) supplies the decline workflow.

## Files that change

- Referrals attribution and Payments coordination at Deposit settlement
- Concurrent invitation and Deposit scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest race between reciprocal invitations. Use concurrent private HTTP requests with independent PostgreSQL transactions and check committed results through invitation statistics and payment history.

- [ ] Race A inviting B against B inviting A while both are eligible. Exactly one invitation persists. With A already linked to B as B’s inviter, race B inviting C against C inviting A and verify the three Customers never form a cycle.
- [ ] Race two eligible inviters for one Customer before any Deposit. Exactly one inviter gains one invited Customer. Replaying both requests preserves the winner and attribution time.
- [ ] Race both invitations against the first Deposit. Settlement succeeds once. If settlement wins, neither invitation persists. If an invitation wins, only that attribution survives. Exercise both orderings and cover external and fully Wallet-funded Deposits.
- [ ] After refunding the first Deposit, retry with a new link in both cases. A previously unattributed Customer remains ineligible and an existing attribution remains unchanged. Verify the original settlement cutoff survives a restart.
