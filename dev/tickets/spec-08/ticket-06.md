# Ticket-06: Refund Telegram Stars and reconcile mixed Deposits

[Spec-08 · Order review, deadlines and declined Deposits](../../specs/spec-08.md)

## What to build

Return external Stars against the original Telegram charge. Use [durable work and reconciliation](../../system-design.md#14-mcp-queues-failures-and-capacity) to distinguish a known failure from an uncertain outcome. Show progress for each source until the full Deposit is accounted for.

## Files that change

- Payments refund worker, Telegram adapter, reconciliation, Manager work list and Persian Order status
- External refund, timeout and mixed funding scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md), [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario using isolated PostgreSQL and a Telegram test adapter that records calls and can time out after applying a refund. Exercise the worker and inspect both Manager and Customer views.

- [ ] Decline a Stars-only Deposit after membership loss. Refund the original payer against the original charge for the receipt amount. Record confirmation evidence and complete the refund once. Repeated jobs and expired leases cannot repeat a completed refund.
- [ ] For a confirmed transient failure, keep the amount pending and retry through durable work after the retry delay, including after queue loss. Show exhausted attempts to the Manager. A timeout or crash with an unknown result must trigger verification before another refund request.
- [ ] Decline a 425-Star Deposit funded by 100 restricted credits and 325 XTR. Restore the credit once and simulate a timeout after Telegram applies the refund. Show 100 restored with evidence and 325 pending verification. Replaying work while evidence is inconclusive issues no second refund.
- [ ] Reconcile against the original charge. Confirmed success completes the 325-Star portion without resending. In a separate case, verification that Telegram did not apply the refund permits a retry. Unrelated evidence cannot complete the portion.
- [ ] Mark refunded only when completed portions total exactly 425. Show the completed breakdown and evidence to the Manager and the refund result to the returning Customer. Verify one Wallet restoration, one successful external refund and no fulfillment.
