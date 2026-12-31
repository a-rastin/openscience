# Ticket-02: Edit thesis proposal titles through review

[Spec-08 · Order review, deadlines and declined Deposits](../../specs/spec-08.md)

## What to build

Extend [thesis proposal intake](../spec-04/ticket-02.md) and the existing Order detail action so the owning Customer can correct the title in Persian. Keep the title consistent across resumed intake, Order history and Manager review.

## Files that change

- Orders intake, versioned title edits, private bot interface and Persian conversation
- Title editing, access and replay scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario editing a saved title through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the edit prompt and return to the current step.

- [ ] Change the title during intake after answering later questions. Resume after a restart and verify the new title, previous answers and current step. Editing remains available through Price Offer presentation.
- [ ] Edit again while awaiting the Deposit and while awaiting review. Both the Customer and Manager see the latest title and version. An 850-Star Rush Quote still has three days and two 425-Star installments. Existing funding stays intact.
- [ ] Require current membership, ownership, thesis proposal writing and an editable state. Reject blank or overlong titles, forged requests for other offerings and edits to accepted or declined Orders without changing any answer.
- [ ] Race two edits from one version. Commit one change and return a conflict with the latest title and version to the losing Customer request. Replaying the winning retry key returns its result without advancing the version again. Reject changed input under that key.
