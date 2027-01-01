# Ticket-12: Report and reconcile outstanding Wallet credit

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Show period-end outstanding Wallet credit alongside receipts and settled value. Reproduce the [reporting example](../../system-design.md#16-security-audit-reports-and-recovery) at successive Tehran cutoffs.

## Files that change

- Reports historical Wallet queries, Unfold credit detail and cross-report reconciliation scenarios
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-11](ticket-11.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a period ending while all 100 Stars of a top-up are allocated. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Compute credit from grant and ledger history through period end, including opening credit from before the range. Include allocated but unspent amounts exactly once. Link the total to contributing grants and entries, including Discount Codes, Referral Rewards and Manager adjustments.
- [ ] With an otherwise empty ledger, top up 100 and reserve all 100. At this cutoff show 100 net receipts, zero settled value and 100 outstanding despite zero available credit.
- [ ] Settle a 425-Star Deposit with that reservation and 325 external Stars. Extend the range and verify 425 net receipts, 425 settled Deposit value and zero outstanding credit.
- [ ] Decline the Order and complete both refund portions. Across the full range verify 100 net receipts, zero net Deposit value and 100 restored credit. Check the original grant restrictions remain visible.
- [ ] Reopen both earlier cutoffs after the refund and reproduce their original totals. Verify later spending and restoration never rewrite historical results and no report balance is independently editable.
