# Spec-11: Manager dashboard, notifications, audit and reports

## Order of work

1. Secure named Manager sessions and record activity.
2. Connect Customer management, work lists and notification controls to the owning modules.
3. Reconcile read-only reports to receipts, allocations and reversals.

## Implementation Decisions

Expose Django Unfold through Caddy HTTPS with MFA, throttling, secure session cookies and CSRF checks. All named Managers have full dashboard permissions. Derive the actor from the session and authorize every document download. Invoke the same Django interfaces as bot actions. Show version conflicts and prohibit direct edits to lifecycle flags, financial history and audit records.

Support Customer record updates, Order and referral history, documents, both installments, Revisions, prices, promotions, Wallet adjustments and configuration. Record sign-ins, document access, changes, decisions and recovery actions with actor, time, target, operation, correlation key, applicable reason and redacted changes. Commit audit entries with mutations. Exclude names, research content, email addresses, tokens and payment payloads from logs and channel captions.

Let Managers configure Persian messages, recipients and schedules, inspect outcomes and retry failures. Keep readiness notices enabled. Persist policy separately from attempts and suppress duplicate effects through [durable work](spec-02.md).

For a selected Tehran date range, show external Stars receipts including top-ups less completed external refunds. Separately group settled installments and Revision fees by purpose and funding source. Attribute reversals to their original purpose. Show period-end outstanding Wallet credit including allocated but unspent grants. Link totals to entries. List outstanding amounts, pending refunds, unfulfilled and overdue Orders and overdue Revisions with drill-down.

## Files that change

Unfold views and session controls, Notifications policy and attempt records, Audit history, Reports queries, work-list indexes and dashboard scenarios.

## Risks

Counting a top-up again when spent inflates revenue. Excluding reservations understates outstanding credit.

## Proof

- Reject missing MFA, forged writes and unauthorized downloads. Trace a Manager price edit and adjustment. Force a failed mutation and verify no partial change. Inspect redaction and blocked history edits.
- Disable optional messages, attempt to disable readiness and retry a failed notice. Verify readiness remains enabled and a completed effect is skipped.
- Top up 100 and reserve it. At that cutoff show 100 outstanding. Settle a 425 Deposit with 325 external Stars. Show 425 net receipts, 425 settled value and zero outstanding. After a full decline refund in the same range show 100 net receipts, zero net Deposit value and 100 restored credit.
- Check Tehran midnight filtering, pending versus completed refunds and links from overdue lists to the correct work.

## Out of Scope

Separate Manager permission tiers and independently editable report balances.

## Further Notes

See [system design §16](../system-design.md) for the full-access decision and reporting definitions.
