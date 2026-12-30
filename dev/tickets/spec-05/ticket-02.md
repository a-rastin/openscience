# Ticket-02: Adjust Wallet credit as a Manager

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Add credit and debit actions to the Customer record in the Manager dashboard. Apply them through Wallet under lock and commit each adjustment with its [Manager audit entry](../../system-design.md#16-security-audit-reports-and-recovery).

## Files that change

- Manager Customer views, Wallet adjustment and audit records
- Dashboard, bot balance and concurrency scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario checking the Wallet after a dashboard adjustment against isolated PostgreSQL. Implement and verify one behavior at a time.

- [ ] A signed-in Manager adds 100 Stars and deducts 40 with reasons. The Customer sees 60 available. The ledger shows +100 and −40 with traceable grant references.
- [ ] Reject unauthorized actions, blank reasons, zero and fractional amounts. No rejected action changes the balance.
- [ ] Record the Manager, Customer, time, reason, correlation key and redacted before and after values. An audit write failure rolls back the adjustment. Neither history is editable.
- [ ] Retrying the same action with the same key applies it once. Reject changed input under that key and stale edits.
- [ ] Race two 60-Star deductions against 100 available. Exactly one succeeds and 40 remains. A deduction can use only unallocated credit.
