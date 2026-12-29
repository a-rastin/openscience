# Spec-01 / Bug-02: Customers cannot open Orders from history

[Bug-02](../code-review/spec-01/bug-02.md) · [Spec-01](../specs/spec-01.md)

**Status:** fixed

## What changed

- Order history now returns a shared `buttons` contract containing one owner-scoped `مشاهده سفارش` control with `order:<reference>` for every displayed Order, plus the existing `صفحه بعدی` next-page control when more Orders remain. (`access/views.py`)
- Removed the bot's duplicate `orders` rendering path so it renders the backend's `buttons` contract directly. (`bot/handlers.py`)
- Updated shared-contract tests for history pagination, aiogram Order opening, and membership loss between pages to expect the `buttons` contract. (`tests/tdd/spec01-ticket05-test02.test.ts`, `tests/tdd/spec01-ticket05-test04.py`, `tests/tdd/spec01-ticket05-test05.test.ts`)
- Recorded the new scenario in `tests/tdd/index.md` and the project changelog under Unreleased. (`tests/tdd/index.md`, `dev/changelog.md`)

## Test evidence

- `tests/tdd/spec01-bug02-test01.test.ts` — Order history returns the shared button contract with an owner-scoped button for every displayed Order.

Verified: new Vitest scenario passes; `npx vitest run --no-file-parallelism` passes all 26 test files; `tests/tdd/spec01-ticket05-test04.py` pytest passes. Full pytest has a pre-existing unrelated failure in `tests/tdd/spec01-ticket01-test02.py` due to group-chat behavior and was not addressed here.

## Files and areas touched

- `access/`: Order history response now emits owner-scoped Order buttons plus next-page control from one contract.
- `bot/`: removed duplicate `orders` button rendering in favor of backend `buttons`.
- `tests/tdd/`: bug-02 scenario, index entry, and shared-contract updates in ticket-05 tests.

## Follow-ups (later tickets)

- Fix the pre-existing group-chat failure in `tests/tdd/spec01-ticket01-test02.py`.
