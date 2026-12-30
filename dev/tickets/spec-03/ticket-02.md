# Ticket-02: Manage rates with version checks and audited history

[Spec-03 · Catalog, Price Offers and fixed Quotes](../../specs/spec-03.md)

## What to build

Let a named Manager edit one rate through the Unfold dashboard. Change the Base Price, Rush surcharge and both durations through the Catalog interface. Commit each successful change alongside its [Manager action history](../../system-design.md#16-security-audit-reports-and-recovery).

## Files that change

- Catalog rate editor, dashboard access and version checks
- Manager action records, migrations, read-only history and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario that edits a rate through the dashboard and reads prices through private HTTP. Exercise competing saves against PostgreSQL and supplement with Django permission and rollback tests.

- [ ] Only an authenticated Manager can save changes. Direct dashboard edits cannot bypass validation, version checks or history.
- [ ] Set PhD thesis terms to 3,100 Stars plus 900 for Rush and 20 / 6 days. The Persian prices view shows 3,100 and 4,000 with those durations after redeployment. The professional doctorate still shows 2,800 and 3,600 for 21 / 7 days.
- [ ] Reject fractional Star amounts, a surcharge that fails to increase the total, nonpositive durations and Rush turnaround equal to or longer than standard. Invalid edits leave terms and version unchanged.
- [ ] Require the last seen version. Race two saves against one version. One advances the version once and the other displays a conflict with the latest terms and version.
- [ ] Each committed edit has one read-only entry with Manager, rate, operation, time, correlation key and redacted before/after values. A failed history write rolls back the edit. Rejected saves add no successful change entry.
