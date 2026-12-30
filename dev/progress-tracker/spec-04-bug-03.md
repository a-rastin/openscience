# Spec-04 / Bug-03 — Overlong researcher names caused a database error

[Review report](../code-review/spec-04/bug-03.md) · [Ticket 03](../tickets/spec-04/ticket-03.md) · [Spec 04](../specs/spec-04.md)

**Status** Fixed.

## What changed

- Research proposal intake previously accepted main researcher names up to 500 characters, though PostgreSQL could only store 255 in `Order.researcher_name`. Intake now reads the maximum length from the Order field and validates the answer before saving it.
- A 256-character answer returns HTTP 400 with `invalid_answer` and marks the Telegram update complete. The draft stays on the main researcher step. A 255-character correction saves to the Order and advances the draft to `other_researchers`.

## Test evidence

- [Ticket 03 scenario 05](../../tests/tdd/spec04-ticket03-test05.test.ts) reproduced HTTP 503 and an incomplete Telegram update for the 256-character answer. After the fix, the same scenario verified the rejection, then confirmed the 255-character correction in PostgreSQL and the draft's advance to `other_researchers`.
- All 73 pytest tests passed.

## Commit history

- `fcdae9c` reproduces the failure when the main researcher name exceeds the Order field limit.
- `1b568e6` enforces the Order field limit during intake validation.
