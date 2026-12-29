# Spec-01 / Bug-04: Backend error responses crash the bot handler

[Bug-04](../code-review/spec-01/bug-04.md) · [Spec-01](../specs/spec-01.md)

**Status:** fixed

## What changed

- Added centralized backend error rendering in the bot so responses containing only `reason` and `action` no longer raise `KeyError: 'message'`, mapping supported reasons to safe Persian messages and localized recovery controls while keeping unknown errors on a default Persian fallback. (`bot/handlers.py`)
- Added a `return_to_main_menu` callback route in the backend so the main-menu recovery control works from stale messages and actions. (`access/views.py`)
- Added the bug-04 scenario asserting every supported error response renders a Persian message with the expected recovery control, without exposing raw reasons or actions. (`tests/tdd/spec01-bug04-test01.py`)
- Recorded the new scenario in `tests/tdd/index.md` and the project changelog under Unreleased. (`tests/tdd/index.md`, `dev/changelog.md`)

## Test evidence

- `tests/tdd/spec01-bug04-test01.py` — Backend error responses render safe Persian messages and recovery controls without crashing the bot handler.

Verified: new pytest scenario passes (`1 passed`).

## Files and areas touched

- `bot/`: centralized error-to-Persian message mapping and recovery button rendering in handlers.
- `access/`: `return_to_main_menu` callback response.
- `tests/tdd/`: bug-04 scenario and index entry.

## Follow-ups (later tickets)

- Fix the pre-existing Telegram ID collision between `tests/tdd/spec01-ticket05-test01.test.ts` and `tests/tdd/spec01-ticket03-test04.test.ts`.
