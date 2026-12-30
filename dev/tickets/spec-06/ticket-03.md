# Ticket-03: Surface payment evidence for reconciliation

[Spec-06 · Telegram Stars checkout and settlement](../../specs/spec-06.md)

## What to build

Let Managers see approved attempts with uncertain charge outcomes and successful payment evidence that Payments cannot safely match. Keep affected approved attempts active until verified evidence resolves the outcome. Reuse the Manager work list conventions from [Spec-02](../../specs/spec-02.md).

## Files that change

- Payments reconciliation cases and evidence handling
- Manager work list, audit history where applicable, and reconciliation scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Spec-02 Ticket-07](../spec-02/ticket-07.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario viewing an uncertain approved attempt in the Manager dashboard against isolated PostgreSQL.

- [ ] Simulate an unknown outcome after approval, then restart. Show the attempt as pending with its reason, Customer, purpose, amount and evidence references. Retain the reservation and reject cancellation, expiry and replacement checkout while the outcome is unknown.
- [ ] Record unmatched or conflicting successful payment evidence independently of current membership. Cover wrong payload, payer, amount or currency, missing charge ID, a conflicting replay of an accepted charge and a distinct charge for an already-settled obligation. Preserve the accepted receipt and show the conflict without a second spend or settlement.
- [ ] Replaying identical evidence adds neither a duplicate case nor financial effects. Keep separate evidence for distinct conflicts. Show actionable case status and references only to authorized Managers, and keep raw payment payloads and credentials out of logs.
- [ ] Process later verified success for a pending approved attempt through normal settlement. Resolve the matching pending case once and retain the case history. Unresolved conflicts remain visible. A Manager has no manual control that can mark an obligation settled or trigger an automatic retry of an uncertain charge.
