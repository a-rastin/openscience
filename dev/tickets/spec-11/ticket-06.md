# Ticket-06: Adjust Wallet credit

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Verify and complete the existing [Manager adjustment](../spec-05/ticket-02.md) from the Customer dashboard with allocated credit, retries and immutable history.

## Files that change

- Customer Wallet actions, Wallet ledger and allocation checks, Audit history
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a Manager debit against reserved credit. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Credit 100 Stars, reserve 80 for an installment and reject a debit of 21. Debit 20 successfully. Verify 80 remains allocated and zero is available. Release the reservation and verify 80 becomes available.
- [ ] Require a nonblank reason and a positive whole-Star amount for each credit or debit. Correct a debit with a compensating entry while retaining the original ledger entry and grant references.
- [ ] Trace the adjustment to the Customer, session actor, time, reason, correlation key and redacted change. Force an audit failure and verify no grant, ledger, version or balance change survives.
- [ ] Repeat an identical submission once and verify one effect. Reject changed input under the same key and show the latest balance on a stale version. Race two debits against the same available credit and verify no overspend.
