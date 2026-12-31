# Ticket-04: Decline reviewed Orders and initiate refunds

[Spec-08 · Order review, deadlines and declined Deposits](../../specs/spec-08.md)

## What to build

Allow a Manager to decline the reviewed version and open a full Deposit refund in one transaction. Orders ends fulfillment and Payments records what each original source is owed. [Wallet restoration](ticket-05.md) and [Telegram refunds](ticket-06.md) process the resulting work.

## Files that change

- Orders review actions, Audit, Payments refund records, transactional outbox and status views
- Decline, competing decisions and refund initiation scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario declining a settled Order from the dashboard with workers paused. Check Customer status through private HTTP and race decisions against isolated PostgreSQL.

- [ ] Require a Manager and check the locked Order’s state and reviewed version. A title edit invalidates an earlier review. Return the latest version for review without opening a refund. Reject decline before settlement or after Manager Acceptance.
- [ ] Decline closes title edits, removes the Order from review and prevents fulfillment and Final Payment. Show the Customer a declined Order with a pending refund. Preserve the Quote, settlement history and existing invitation attribution.
- [ ] For a 425-Star Deposit funded by two allocations of 60 and 40 and a 325-Star receipt, record three pending portions linked to their original sources. Enforce uniqueness per allocation or receipt. Verify single-source Deposits create only the applicable portions.
- [ ] Commit the decision, updated version, Manager audit entry, portions and durable refund work together. Failure to persist the audit entry or work rolls back all changes. Replaying the decision creates no duplicate work or portions.
- [ ] Race acceptance and decline on one version. Exactly one decision and its audit entry commit. Only acceptance sets a deadline and only decline opens a refund. The losing action reports the latest state and version.
