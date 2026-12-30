# Spec-04 / Ticket-01: Start, resume and discard intake drafts

[Ticket-01](../tickets/spec-04/ticket-01.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Added `IntakeDraft` and `IntakeAnswer` models and migration `0009_intakedraft_intakeanswer_and_more`: one draft linking one-to-one to an Order with offering, current step, version, status (`active`, `discarded`, `completed`), timestamps and discarded time, plus one answer per draft field; database constraints enforce one active draft per Customer, valid status and unique answers per draft field. (`orders/models.py`, `orders/migrations/0009_intakedraft_intakeanswer_and_more.py`)
- Added `orders.intake` services for starting, resuming, answering and discarding drafts: Customer and draft row locks, one active draft per Customer, switching blocked until completion or discard, resuming the same offering's active draft, validated answers persisted in PostgreSQL with step advancement and version increments, invalid answers leaving step/version/answers unchanged, stale version and wrong-step rejection returning current state, retry key binding through `MutationRetry` with replay for identical input and `retry_key_conflict` for changed input, and discard marking the draft discarded while preserving the linked Order and any quoted obligations. (`orders/intake.py`)
- Added private `intake:start:<offering>`, `intake:resume:<draft>`, `intake:answer:<draft>:<step>:<version>[:<value>]` and `intake:discard:<draft>:<version>` actions plus the Persian `shop` view listing all six offerings and plain-message handling for the active draft's current step, with owner-scoped draft access, `draft_not_found` for foreign/discarded references and stable failure reasons/actions. (`access/views.py`)
- Added Persian bot rendering for intake questions, state buttons (options and discard) and safe error prompts for draft/intake failures. (`bot/handlers.py`)
- Added eight spec-04 ticket-01 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket01-test01.test.ts` — Concurrent starts for one Customer leave one active draft, starting another offering returns `intake_in_progress` with the active form, and returning to the same offering resumes it.
- `tests/tdd/spec04-ticket01-test02.test.ts` — Submitted university survives bot/backend restart and Valkey cache loss, resuming at Degree with the answer intact; invalid input leaves the same question, step and accepted answers in place.
- `tests/tdd/spec04-ticket01-test03.test.ts` — Wrong step and stale version return the current step and version; replaying an identical request advances once, and reusing its retry key with different input returns `retry_key_conflict`.
- `tests/tdd/spec04-ticket01-test04.test.ts` — Intake actions require private chat and fresh channel membership on every action; another Customer cannot read, answer or discard a draft even with its reference.
- `tests/tdd/spec04-ticket01-test05.test.ts` — Explicit discard allows a fresh form, late answers from the old form cannot affect it, and the discarded draft's quoted Order and obligations remain unchanged.
- `tests/tdd/spec04-ticket01-test06.test.ts` — Persian shop lists offerings, `intake:start` begins a draft, and a plain Persian message saves the university answer and returns the Degree question.
- `tests/tdd/spec04-ticket01-test07.py` — aiogram Persian conversation renders the shop, intake questions, choice buttons and next-step controls.
- `tests/tdd/spec04-ticket01-test08.py` — Stale intake answers render a Persian error with the current Degree buttons and recovery controls.

Full suite: 89 Vitest tests and 65 pytest tests passed. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `orders/models.py`, `orders/migrations/0009_intakedraft_intakeanswer_and_more.py`: `IntakeDraft` and `IntakeAnswer` models, constraints and migration.
- `orders/intake.py`: draft lifecycle, validation, locking, version/step checks, retry handling and discard.
- `access/views.py`: Persian shop view, intake callback/message actions, owner scoping and failure responses.
- `bot/handlers.py`: Persian intake question rendering, buttons and error prompts.
- `tests/tdd/`: eight spec-04 ticket-01 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-01.md`, `dev/why/intake.md`, `dev/why/index.md`: changelog, ticket progress record and discard rationale.

## Follow-ups (later tickets)

- Ticket-02 completes thesis proposal intake (Major, title, study type, student, supervisors and optional advisors); later tickets cover the remaining offerings, uploads, Synthetic Data consent, optional instructions/Discount Codes and Price Offers only after valid intake.
