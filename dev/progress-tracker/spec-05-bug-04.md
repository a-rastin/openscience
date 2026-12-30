# Spec 05 / Bug 04 — Editing a Discount Code could truncate the deadline

[Review report](../code-review/spec-05/bug-04.md) · [Ticket 03](../tickets/spec-05/ticket-03.md) · [Spec 05](../specs/spec-05.md)

**Status** Fixed.

## What changed

- The dashboard accepted seconds when a Manager set a Discount Code deadline, but the reopened form displayed only hours and minutes. Saving a change to another term could shorten the redemption deadline by up to 59 seconds.
- The editable field now displays nonzero seconds in Tehran local time using the Solar Hijri calendar. Resubmitting the field while editing other terms preserves the saved UTC instant.

## Test evidence

- Before the fix, `npm test -- tests/tdd/spec05-ticket03-test09.test.ts` failed because changing the amount from 80 to 90 Stars shifted the stored deadline from `2026-11-01T09:04:56Z` to `2026-11-01T09:04:00Z`. After the fix, the form reopened with `۱۴۰۵/۰۸/۱۰ ۱۲:۳۴:۵۶` and the amount edit preserved both the Discount Code identity and the original UTC deadline. See the [Vitest regression](../../tests/tdd/spec05-ticket03-test09.test.ts).
- `npm test -- spec05-ticket03 spec01-ticket06` passed nine tests across nine files.
- `.venv/bin/pytest -q tests/tdd/spec05-ticket03-*.py tests/tdd/spec01-ticket06-*.py` passed five tests.

## Commit history

- `f4f299b` adds the failing deadline regression.
- `aad1fab` preserves deadline seconds in editable fields.
