# Ticket-09: Rehearse disaster recovery

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Run a timed drill from an actual isolated backup through verified resumption. Compare measured data loss and recovery duration with the 24-hour loss target and one-day restoration target. See [system design §16](../../system-design.md#16-security-audit-reports-and-recovery).

## Files that change

- Disaster recovery runbook, repeatable drill fixtures and redacted evidence record
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-08](ticket-08.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a drill reporting success while an unresolved refund is automatically replayed. Verify one behavior at a time.

- [ ] Record a known baseline, take a coordinated backup, then delete one document and settle a new Stars charge. Remove a different file from the working restore copy and include a refund with uncertain outcome. Keep independent expected results outside the failed environment.
- [ ] Simulate VPS loss. Record incident time, latest usable cutoff and recovery start. Restore on clean isolated storage using off-host data and separately held keys. Verify writes, polling and outbound work remain paused during validation.
- [ ] Verify deletion enforcement, recovered file hashes or flagged gaps, Quote splits and ledger totals. Reconcile the new charge once and demonstrate that the unresolved refund remains held.
- [ ] Resume one receiver and monitor retries. Verify an authorized member can retrieve an intact paid Order, another Customer cannot, and neither a deleted file nor a completed financial effect reappears.
- [ ] Record time of verified resumption, elapsed outage, recovery point age and actual lost records or files after reconciliation. Compare both targets explicitly. Exercise stale-backup alerting and record failures, corrective actions and rerun results before launch.
