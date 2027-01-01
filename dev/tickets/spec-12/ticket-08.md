# Ticket-08: Reconcile payments and resume pending work

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Compare restored payment history with Telegram Stars transactions since the recovery point. Rebuild work from durable records using the [retry and replay rules](../../system-design.md#14-mcp-queues-failures-and-capacity). See [system design §16](../../system-design.md#16-security-audit-reports-and-recovery).

## Files that change

- Telegram transaction adapter, Payments reconciliation, outbox recovery and restart procedure
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-07](ticket-07.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a post-backup charge being missed when an affected Customer resumes checkout. Verify one behavior at a time.

- [ ] Keep normal writes, polling and outbound jobs paused while reading all transaction pages since the cutoff. Compare charge identifiers, amounts, purposes and refund evidence with restored attempts and receipts. Treat an incomplete transaction history as unresolved.
- [ ] Reconcile a verified missing receipt once. Quarantine unmatched or conflicting charges and block affected payments until resolved. Verify repeating reconciliation leaves receipts, Wallet entries and Referral Rewards unchanged.
- [ ] Verify the outcome of an uncertain external refund before retrying. Preserve an unresolved portion for Manager review and never restore a completed Wallet portion twice. Audit reconciliation decisions and their evidence.
- [ ] Start with an empty broker and rebuild eligible pending work from durable inbox and outbox records. Recheck expired leases, prior completion, ownership, membership and deletion state. Exclude uncertain financial effects from automatic replay.
- [ ] Resume one poller after checks pass and monitor retries. Replay an update and a worker job, verifying no duplicate settlement, refund or reward. Confirm unresolved cases remain blocked while unaffected Orders progress.
