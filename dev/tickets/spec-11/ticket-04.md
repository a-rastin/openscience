# Ticket-04: Manage Orders, documents and Revisions

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Connect the existing [review](../spec-08/ticket-01.md), [Delivery](../spec-09/ticket-03.md) and [Revision](../spec-10/ticket-04.md) actions from Order detail. Keep decisions and file checks in the owning modules.

## Files that change

- Unfold Order and Revision views, authorized document downloads, Delivery and Audit
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a direct document request without a verified Manager session. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Authorize every download against the session, target and document version. Deny anonymous, mismatched, deleted and quarantined references without disclosing bytes or storage paths. Audit authorized access to the exact document and serve its unchanged bytes.
- [ ] Show the selected Quote, Deposit and Final Payment separately, including amounts, funding and refund progress. Link the correct instructions, source documents and applicable Synthetic Data consent.
- [ ] Accept a reviewed Order and show its deadline. Decline a separate Order and show its source-matched refund progress. Reject acceptance after a concurrent title edit and display the latest version for review.
- [ ] Register a validated ZIP and mark the Order ready through Delivery. Show missing formats on rejection. Preserve the Final Payment gate and trace a controlled recovery of a failed delivery.
- [ ] Open the latest Revision amendment and fee state. Reject stale or unpaid confirmation, confirm an eligible version and show its 96-hour deadline. Route revised files to that Revision without creating another Final Payment. Trace decisions and recovery actions in Audit.
