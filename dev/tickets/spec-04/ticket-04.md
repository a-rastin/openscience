# Ticket-04: Complete proposal and thesis editing intake

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Use the [editing prompts](../../../idea.md) for both offerings. Keep required comments separate from [optional instructions](ticket-08.md). Exercise the [private document interface](../../specs/spec-09.md) with prepared private references while storage work is pending.

## Files that change

- Orders editing answers and document checks, Persian upload and comment prompts
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Require an existing proposal for proposal editing and an existing thesis for thesis editing before asking for comments.
- [ ] For each offering accept text alone, a comments file alone or both. Preserve both parts when supplied together. Empty comments without a file cannot advance.
- [ ] Reject missing, unavailable or wrong-purpose references and files belonging to another Customer or Order, including another Order of the same Customer. Keep the current question and any accepted document.
- [ ] Resume after the original upload and complete comments without uploading the original again. The Order retains distinct original and comments references.
