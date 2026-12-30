# Ticket-03: Complete research project proposal intake

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Use the [Persian research project prompts](../../../idea.md) to collect the study details and researchers before the [optional questions](ticket-08.md).

## Files that change

- Orders research project answers, Persian questions and study type choices
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Ask for the university where the study takes place, project title, study type and main researcher. Do not request Degree, Major or supervisors.
- [ ] Display the ten original choices. Accept `نوع مطالعه را نمی‌دانم` and reject an unknown callback without advancing.
- [ ] Require a main researcher even when the Customer supplies other names. A blank response preserves the project title and study type.
- [ ] Allow other researchers to be supplied or skipped. Resume with the correct researcher names and Customer ownership in both cases.
