# Spec-04 / Ticket-04: Complete proposal and thesis editing intake

[Ticket-04](../tickets/spec-04/ticket-04.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Added `FileReference.purpose` and `FileReference.available` with migration `0010_filereference_purpose_available`, and validated intake file references by owning Order, expected purpose and availability. (`orders/models.py`, `orders/migrations/0010_filereference_purpose_available.py`, `orders/intake.py`)
- Completed `proposal_editing` and `thesis_editing` intake through the original upload step and the Persian comments prompt, rejecting missing, unavailable, wrong-purpose, other-Order and foreign references with `invalid_answer` while keeping the current question, version and accepted answers. (`orders/intake.py`, `access/views.py`)
- Accepted comments as text alone, a comments file alone or both, stored separately as `comments` and `comments_file` answers, and rejected blank comments without a file. (`orders/intake.py`)
- Forwarded Telegram document uploads and captions as file references so the Persian aiogram editing conversation accepts original and comments files plus comment text. (`bot/handlers.py`)
- Added five spec-04 ticket-04 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket04-test01.test.ts` — Proposal editing asks for an available proposal reference for its own Order before comments; rejects missing, unavailable, wrong-purpose, other-Order-of-same-Customer and foreign references without advancing or changing stored state; accepts a valid reference and moves to comments.
- `tests/tdd/spec04-ticket04-test02.test.ts` — Thesis editing rejects a wrong-purpose reference, accepts a valid thesis reference, advances to comments and completes with a comments file alone stored as `comments_file`.
- `tests/tdd/spec04-ticket04-test03.test.ts` — Both editing offerings reject blank comments while preserving the original, accept comments text alone, file alone or both, and store distinct `comments` and `comments_file` answers when both are supplied.
- `tests/tdd/spec04-ticket04-test04.py` — Persian aiogram conversation renders the original upload prompt and comments prompt, forwards document uploads and caption comments, and completes with distinct original, `comments` and `comments_file` answers.
- `tests/tdd/spec04-ticket04-test05.test.ts` — Resume after proposal upload across server restart and cache clear keeps the accepted original, rejects missing/unavailable/wrong-purpose/other-Order/foreign comments references, and completes with distinct original and comments references.

Targeted Vitest run: `4 files / 4 tests passed`. Full pytest: `69 passed`. Implementation history includes commits `97750a0` (reference validation and migration), `c83c580` and `bf8a9df` (comments file and combined comments), and `15677d9` (Persian document forwarding), with test coverage in `a1f5881`.

## Files and areas touched

- `orders/models.py`, `orders/migrations/0010_filereference_purpose_available.py`, `orders/intake.py`: file-reference purpose/availability validation, comments modes and distinct stored answers.
- `access/views.py`: forwarded file references from private callbacks and messages into intake answers.
- `bot/handlers.py`: document upload and caption forwarding in the Persian conversation.
- `tests/tdd/`: five spec-04 ticket-04 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-04.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-08 adds optional instructions and Discount Code redemption after valid editing answers.
- Later storage work replaces prepared private file references with durable upload handling; Price Offers are presented only after valid intake.
