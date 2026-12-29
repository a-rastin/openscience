# Spec-01 / Bug-03: Pagination exceeds Telegram's callback limit

[Bug-03](../code-review/spec-01/bug-03.md) · [Spec-01](../specs/spec-01.md)

**Status:** fixed

## What changed

- Replaced signed JSON Order history cursors with short opaque server-side tokens stored in `OrderHistoryCursor` (Customer-bound keyset position) so generated `callback_data` stays within Telegram's 64-byte limit. (`access/views.py`, `access/models.py`, `access/migrations/0003_orderhistorycursor.py`)
- Foreign, tampered, or malformed cursors still fail closed with an indistinguishable 404. (`access/views.py`)
- Added the bug-03 scenario asserting every generated Order history callback is 1–64 UTF-8 bytes and recorded it in `tests/tdd/index.md`. (`tests/tdd/spec01-bug03-test01.test.ts`, `tests/tdd/index.md`)
- Updated the project changelog under Unreleased. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec01-bug03-test01.test.ts` — Every generated Order history callback fits within Telegram's 64-byte limit.

Verified: new Vitest scenario passes, along with `tests/tdd/spec01-ticket05-test02.test.ts`, `tests/tdd/spec01-ticket05-test03.test.ts`, and `tests/tdd/spec01-bug02-test01.test.ts`. Full `npx vitest run --no-file-parallelism` has a pre-existing unrelated failure in `tests/tdd/spec01-ticket05-test01.test.ts` caused by a Telegram ID collision with `tests/tdd/spec01-ticket03-test04.test.ts`; that test passes when run alone and was not addressed here.

## Files and areas touched

- `access/`: short opaque server-side Order history cursor model, migration, and cursor encode/decode.
- `tests/tdd/`: bug-03 scenario and index entry.

## Follow-ups (later tickets)

- Fix the pre-existing Telegram ID collision between `tests/tdd/spec01-ticket05-test01.test.ts` and `tests/tdd/spec01-ticket03-test04.test.ts`.
