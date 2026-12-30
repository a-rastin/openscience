# Ticket-06: Release reservations and protect allocated credit

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Release unspent allocations when [Payments](../../specs/spec-06.md) confirms valid cancellation or expiry before checkout approval. Verify the interaction with Manager deductions using the same Wallet interface and locks. Payments owns the decision to cancel or expire.

## Files that change

- Wallet release action, allocation guards and Manager deduction handling
- Dashboard, private balance and PostgreSQL race scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario using isolated PostgreSQL to verify that a Manager cannot deduct reserved credit. Implement and verify one behavior at a time.

- [ ] Reserve 80 thesis-writing-only and 40 unrestricted credits from 180 total. A Manager deduction of 61 fails while 120 is reserved. Both allocations and the 60 available remain intact.
- [ ] Cancel before approval. Verify 180 available and zero allocated, with 80 still restricted and 100 unrestricted. Repeat with expiry on a separate attempt.
- [ ] Replaying cancellation or expiry cannot release credit twice or affect another attempt. No release creates a grant or posts a spend.
- [ ] Keep approved but uncertain allocations pending. Use a settled allocation fixture to verify that a late release cannot restore spent credit.
- [ ] Race a 120-Star reservation and a 61-Star deduction against 180. Verify a valid serial outcome with no negative balance, overwritten allocation or lost debit.
