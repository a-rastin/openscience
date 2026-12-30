# Ticket-02: Complete thesis proposal intake

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Collect the [Persian thesis proposal answers](../../../idea.md) through advisors. Save the title for [later review](../../specs/spec-08.md). Leave extra instructions and Discount Code entry to [Ticket-08](ticket-08.md).

## Files that change

- Orders thesis proposal answers, Persian questions and choice buttons
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Ask for university, Degree, Major, title, study type, student and supervisors in order. A missing required value keeps the Customer on that question.
- [ ] Exercise all five listed Degrees with an unfamiliar free-text Major. Preserve the chosen Degree even when another Degree has the same Base Price.
- [ ] Offer all ten original study types, including `نوع مطالعه را نمی‌دانم`. Reject an unlisted choice without losing the title.
- [ ] Accept one or more supervisors and allow advisors to be supplied or skipped. On resume, the named student and supervisors remain attached to the ordering Customer’s draft.
