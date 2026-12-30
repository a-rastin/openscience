# Ticket-03: Accept reviewed Orders and establish deadlines

[Spec-08 · Order review, deadlines and declined Deposits](../../specs/spec-08.md)

## What to build

Let a Manager commit to the Order version shown in review. Use the duration from the [fixed Quote](../spec-03/ticket-05.md) and make the deadline visible to the Customer and Manager. [Delivery](../../specs/spec-09.md) takes over accepted work.

## Files that change

- Orders acceptance action, Manager dashboard, Audit and Persian deadline views
- Acceptance, deadline and concurrent edit scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario using a controlled clock, an authenticated Manager session and Customer requests through private HTTP. Run races against isolated PostgreSQL.

- [ ] Require a Manager and lock the Order before checking awaiting-review state and reviewed version. Reject an unpaid Order. A stale review returns the current version and answers for fresh review without creating a commitment.
- [ ] Accept a three-day Rush Order 48 hours after Deposit settlement. Store Manager Acceptance and the due instant in UTC exactly 72 hours apart. Show the deadline in Tehran local time on the Solar Hijri calendar. Catalog changes before or after acceptance leave the selected duration and deadline intact.
- [ ] Remove the Order from review, show acceptance in Order history and close title editing. Commit the version change, acceptance, deadline and redacted Manager audit entry together. An audit failure leaves the Order editable in review.
- [ ] Race a title edit against acceptance. If the edit wins, require review of the new title. If acceptance wins, reject the edit as locked. Verify both outcomes with controlled ordering.
- [ ] An identical retry returns the original commitment. A second acceptance with a fresh key cannot move the deadline or create another audit entry.
