# Ticket-06: Complete thesis writing intake with findings or data

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Follow the [Persian thesis questions](../../../idea.md) through the evidence decision. Use prepared [private document references](../../specs/spec-09.md) for the proposal, findings and data. Leave the neither-available branch pending [consent](ticket-07.md).

## Files that change

- Orders thesis answers and evidence checks, Persian questions and upload prompts
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Require university, one of the five Degrees, free-text Major and a proposal file. Accept an unfamiliar Major at every Degree.
- [ ] Ask about findings first. A yes requires a findings file and skips the data question. A no asks about data, where a yes requires a data file.
- [ ] For every required upload, reject missing, unavailable, wrong-purpose and foreign Customer or Order references. Resume at the outstanding upload with prior answers intact.
- [ ] A missing promised file never counts as a negative answer. Only two explicit negative answers reach the consent question. Pricing remains blocked there.
- [ ] Both valid file paths finish evidence collection without requesting consent, extra instructions or a Discount Code.
