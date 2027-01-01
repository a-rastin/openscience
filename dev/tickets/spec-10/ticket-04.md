# Ticket-04: Confirm a Revision and start its deadline

[Spec-10 · Free and paid Revisions](../../specs/spec-10.md)

## What to build

Show the Manager the current request, version history and fee status. Confirm only the reviewed version and show its deadline to both the Manager and Customer using the [deadline rules](../../system-design.md#11-lifecycles).

## Files that change

- Revisions confirmation and deadlines, Manager dashboard, Audit and Persian Order history
- Confirmation, stale review and deadline scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest dashboard scenario. Let an authenticated Manager inspect current text or securely open the Word document and identify the reviewed version. Deny unauthorized access and record document access without logging its contents.
- [ ] Allow a free Revision or one with a settled fee. Reject an unpaid request even after pre-checkout approval. A timely free submission amended and confirmed after the cutoff stays free.
- [ ] Race an amendment against confirmation in PostgreSQL. If the amendment wins, show the latest version and require fresh review without starting a deadline. If confirmation wins, reject the replacement and preserve exactly the content reviewed.
- [ ] Commit the confirmed version, confirmation instant, due instant and redacted Manager audit entry together. Confirm at 2027-01-01 10:00 UTC and verify a deadline of 2027-01-05 10:00 UTC, exactly 96 hours later. Show the same instant in Tehran Solar Hijri time on the dashboard and in Persian Order history.
- [ ] Replay confirmation and race two Managers. Record one transition without shifting the deadline. Reject later amendments and keep the Revision open for delivery. Preserve earlier Revision deadlines and the original Order’s Manager Acceptance deadline.
