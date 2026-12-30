# Spec-02 / Bug-03: Replay can return another customer's data

[Bug-03](../code-review/spec-02/bug-03.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- Existing update receipts now require the replay to match the stored sender ID, Customer ID and canonical JSON payload before returning the stored result or proceeding with processing. (`access/inbox.py`)
- Conflicting requests return 409 `update_id_conflict` with action `use_new_update_id`, leaving the original receipt unchanged, and the update view re-raises `APIException` so the conflict response is not sanitized into a generic failure. (`access/inbox.py`, `access/views.py`)
- Added a safe Persian `update_id_conflict` prompt and mapped `use_new_update_id` to the main menu control. (`bot/handlers.py`)
- Added bug-03 scenarios covering conflicting replays and changed input under an existing pending update receipt, and indexed them in the TDD test list. (`tests/tdd/spec02-bug03-test01.test.ts`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug03-test01.test.ts` — Conflicting request under an existing update ID returns 409 and preserves the original receipt.
- `tests/tdd/spec02-bug03-test01.test.ts` — Changed input under an existing pending update ID is rejected without processing the receipt.

Verified: targeted Vitest (`spec02-bug03-test01`, `spec02-ticket01-test01/02/03/06`) `6 passed`; full pytest suite `27 passed`. Full Vitest had 65/66 files pass with an unrelated timing assertion in `tests/tdd/spec02-ticket06-test02.test.ts` (1090ms vs 1000ms threshold, also failing in isolation). Implementation history has failing-test and passing-implementation commits.

## Files and areas touched

- `access/inbox.py`, `access/views.py`: receipt identity validation, canonical payload comparison and 409 conflict propagation.
- `bot/handlers.py`: safe Persian conflict prompt and main-menu recovery control.
- `tests/tdd/`: bug-03 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-03.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
