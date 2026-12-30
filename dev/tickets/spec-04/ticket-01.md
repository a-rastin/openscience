# Ticket-01: Start, resume and discard intake drafts

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Connect the Persian shop to Orders. Use the university question in thesis proposal writing to demonstrate a saved answer and the next question. Keep the draft in PostgreSQL under the [intake and access rules](../../system-design.md).

## Files that change

- Orders draft and answer records, migrations, shop actions and resume prompts
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Two concurrent starts for one Customer leave one active draft. Choosing another offering requires completion or explicit discard. Returning to the same form resumes it.
- [ ] Submit a university, restart the bot and backend, then clear Valkey. Resume at Degree with the university intact. Invalid input leaves the same question and accepted answers in place.
- [ ] Reject a wrong step or stale version and return the current step. Replaying an identical request advances once. Reusing its retry key with different input fails.
- [ ] Require private chat and fresh membership on each action. Another Customer cannot read, answer or discard the draft, even with its reference.
- [ ] Explicit discard allows a fresh form. Late answers from the old form cannot affect it. Discard leaves a quoted Order and its obligations intact.
