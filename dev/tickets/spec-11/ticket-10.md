# Ticket-10: Report net external Stars receipts

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Show read-only external Stars receipts and completed external refunds for a selected Tehran date range using [Payments evidence](../spec-06/ticket-03.md).

## Files that change

- Reports date filters, Payments queries, Unfold totals and entry links
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for receipts immediately either side of Tehran midnight. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Accept a Solar Hijri date range, reject reversed ranges and filter UTC instants from local midnight on the first day up to but excluding midnight after the last day. Verify adjacent ranges have no gaps or overlap.
- [ ] Count a 100-Star top-up and a 325-Star external Deposit payment once each for 425 net receipts. Exclude Wallet spending, duplicate evidence, checkout approvals and unsettled attempts. Include verified external Final Payments and Revision fees.
- [ ] Leave 425 unchanged while the external refund is pending. On completion deduct 325 once for a same-range net of 100. If completion is in a later range, show the deduction there and preserve the earlier result.
- [ ] Link gross receipts and deductions to the matching entries. Verify their signed sum equals the displayed net and that no dashboard write can override a total.
