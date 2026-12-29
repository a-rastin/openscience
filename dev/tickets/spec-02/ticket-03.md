# Ticket-03: Protect concurrent edits and financial effects

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Exercise the existing title edit and payment evidence paths with different retry keys. Serialize competing writes in PostgreSQL and enforce financial uniqueness independently of request replay. Leave invoice matching and settlement to [Spec-06](../../specs/spec-06.md).

## Files that change

- Order edit checks, Payments evidence handling and uniqueness migration, private DRF responses
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Run races against PostgreSQL and supplement with Django tests for database constraints.

- [ ] An attempted title change without a valid last seen version returns 400 and leaves the Order untouched. Opening the edit prompt alone still works.
- [ ] Submit two different titles for version 4 concurrently with distinct keys. One succeeds, the other returns 409 with the latest authorized version 5. Reopening the Order shows the winning title.
- [ ] A locked Order refuses the edit even with the current version. A foreign reference reveals no title or version.
- [ ] Submit the same successful payment concurrently under two different keys and repeat after restart. One Telegram charge ID produces one accepted payment record. Conflicting evidence cannot overwrite it or create a second financial effect.
- [ ] Two distinct valid charge IDs remain independently recordable. Events without a charge ID cannot collapse into one because of an empty identifier.
