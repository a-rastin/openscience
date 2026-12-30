# Ticket-05: Complete paper writing intake

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Collect a thesis or research project as the paper source using the [Persian paper flow](../../../idea.md). Accept either source under the [agreed intent](../../intent.md). Use prepared [private document references](../../specs/spec-09.md) to verify intake independently of storage work.

## Files that change

- Orders paper source answers and reference checks, Persian source and upload prompts
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Complete the source step once with a thesis and once with a research project. Each path requires only its chosen file and leads to [optional questions](ticket-08.md).
- [ ] An unsupported choice, plain text in place of a file or a missing upload leaves the source step incomplete.
- [ ] Reject unavailable references and those for another purpose, Customer or Order. Retrying with an eligible file succeeds without restarting.
- [ ] After restart the Order retains the chosen source type and its private reference. No private storage path appears in bot replies.
