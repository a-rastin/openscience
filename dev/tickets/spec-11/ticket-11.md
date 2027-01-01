# Ticket-11: Report settled installments and Revision fees

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Use the same Tehran date filter to report settled value separately from external receipts. Trace [source allocations and reversals](../spec-05/ticket-07.md) to the original purpose.

## Files that change

- Reports settlement and reversal queries, Unfold funding breakdown and entry links
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-10](ticket-10.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a Deposit funded by both Wallet credit and external Stars. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Group Deposit, Final Payment and Revision fees separately. A 425-Star Deposit funded by 100 Wallet credit and 325 external Stars contributes 425 once. The top-up adds no settled Order value.
- [ ] Include a fully Wallet-funded Final Payment and a paid 100-Star Revision under their own purposes and sources. Exclude unpaid fees, reservations and checkout approvals.
- [ ] Attribute completed reversals to the original purpose and source in the period they occur. Restore 100 Wallet credit while 325 remains pending externally and show 325 net Deposit value. Complete the external refund and show zero for the combined range.
- [ ] Follow each subtotal to its settlements and reversals. Reconcile the signed entries by purpose and funding source and verify a repeated refund confirmation cannot change the totals twice.
