# Ticket-07: Configure notification policies

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Let Managers configure Persian messages, recipients and schedules while preserving the [required readiness notice](../spec-09/ticket-04.md). Connect the existing optional notification setting to the policy.

## Files that change

- Notifications policy and scheduling, Unfold configuration, readiness work and Audit
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for an attempt to disable readiness through a forged form. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Save a Persian message, intended recipients and schedule. Reload the policy, verify right-to-left text and Tehran local schedule display, and check that only intended recipients have work due at the scheduled instant.
- [ ] Disable optional notifications and verify an optional event produces no send. Reject attempts to disable readiness or remove its required Customer recipient. Mark an Order ready and verify one notice remains due for its owner.
- [ ] Reject invalid schedules, empty messages and stale changes. Show the current version on conflict. Commit each accepted change with a redacted Manager audit entry.
- [ ] Store policy separately from send attempts. Editing a policy preserves prior outcomes. Use [transactional work](../spec-02/ticket-05.md) so a rolled-back readiness change leaves no send and replay creates no duplicate work.
