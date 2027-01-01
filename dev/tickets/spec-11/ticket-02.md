# Ticket-02: Enforce Manager audit history

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Use the existing [rate change](../spec-03/ticket-02.md) to trace a dashboard mutation from the named session to read-only Audit history. Apply the same recording rules to existing decisions and recovery actions.

## Files that change

- Audit records and Unfold history, Manager action handlers, log and channel caption formatting
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a price change whose audit write fails. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Force a database failure while recording the action. Verify that neither the rate nor its version changes and no successful action remains. A successful retry commits the change and its audit entry together.
- [ ] Find a price edit, an Order decision and a recovery action by correlation key. Verify session actor, timestamp, target, operation, applicable reason and redacted before and after values. An identical retry records a single committed change.
- [ ] Use distinctive names, research text, email addresses, tokens and payment payloads in test input. Inspect audit details, logs including errors, and private channel captions for leaks. Preserve safe identifiers for tracing.
- [ ] Attempt direct and bulk edits through Unfold, including forged requests. Block creation, replacement or deletion of audit and financial history and arbitrary changes to lifecycle flags. Keep authorized business actions available.
