# Ticket-09: Track outstanding and overdue work

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Give Managers read-only work lists with links to the originating obligations, refunds, Orders and Revisions. Follow the [lifecycle rules](../../system-design.md#11-lifecycles).

## Files that change

- Unfold work lists, Reports queries and state and deadline indexes
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for an overdue Revision linked to an Order with multiple Revisions. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] List outstanding amounts by Customer, Order and purpose. Distinguish Deposit, Final Payment and payable Revision fees. Show credit applied and remaining Stars without treating checkout approval as settlement. Remove settled amounts.
- [ ] Show pending refunds with unresolved portions and links to the original Deposit. Complete one portion and verify only the unresolved portion remains pending. Remove the refund on completion.
- [ ] Separate unfulfilled Orders from overdue Orders and overdue Revisions. Compare each applicable deadline with a controlled clock just before, at and after it. Exclude declined Orders and completed work from active queues.
- [ ] Show Tehran Solar Hijri deadlines and follow each row to the exact work item, including the correct Revision version. Verify state and deadline filtering against mixed records and support the queries with indexes.
