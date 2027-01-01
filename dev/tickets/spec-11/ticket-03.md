# Ticket-03: Manage Customer records and history

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Let a Manager update a Customer’s display name and follow their [Order history](../spec-01/ticket-05.md), invitation attribution and Referral Rewards from the same record.

## Files that change

- Access Customer views and update interface, Orders and Referrals history queries, Audit
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for two Managers editing the same Customer version. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Save a valid display name through Access. Reload the record and verify the new value and a redacted audit entry. Reject overlong input without a partial change.
- [ ] Submit an older version after a competing update. Show the latest record and version, preserve the winning edit and allow a reviewed resubmission. Replaying the same successful request creates no second change.
- [ ] Reject forged changes to Telegram identity, first Deposit evidence, Wallet balances and invitation attribution. A profile edit leaves all existing links intact.
- [ ] With two Customers and repeat Orders, follow each Order to the correct detail. Distinguish the inviter, invited Customers and each earned Referral Reward. Show empty history for a Customer without activity.
