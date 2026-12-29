# Spec-01 / Bug-01: Incoming payment evidence is discarded

[Bug-01](../code-review/spec-01/bug-01.md) · [Spec-01](../specs/spec-01.md)

**Status:** fixed

## What changed

- Handled Telegram `successful_payment` messages explicitly in the bot and forwarded complete payment evidence as kind `successful_payment`, forwarding `refunded_payment` as `refund_request`, without exposing evidence in user replies. (`bot/handlers.py`, `bot/backend.py`)
- Added the Payments module with initial migration and services that durably record incoming `successful_payment` and `refund_request` events before acknowledging, independently of channel membership, while still requiring private chat and preserving complete evidence. (`payments/models.py`, `payments/services.py`, `payments/migrations/0001_initial.py`, `access/views.py`, `openscience/settings.py`)
- Recorded both new scenarios in `tests/tdd/index.md` and the project changelog under Unreleased. (`tests/tdd/index.md`, `dev/changelog.md`)

## Test evidence

- `tests/tdd/spec01-bug01-test01.py` — A Telegram `successful_payment` message is forwarded with complete payment evidence as kind `successful_payment` rather than a generic empty message.
- `tests/tdd/spec01-bug01-test02.test.ts` — Incoming payment evidence and refund requests are durably recorded before acknowledgement independently of channel membership, including non-members and private-chat enforcement.

Verified: new aiogram pytest passes; `npx vitest run --no-file-parallelism` passes all 25 test files. (`npx vitest run` with parallel files has pre-existing harness global-state interference, so sequential is the valid run.)

## Files and areas touched

- `bot/`: explicit `successful_payment` and `refunded_payment` forwarding preserving full evidence, no evidence leakage in replies.
- `access/`: private update endpoint records payment and refund events durably before acknowledging, exempt from membership gate.
- `payments/`: new app with durable event model, services, and migration `0001_initial`.
- `openscience/`: registered Payments app in settings.
- `tests/tdd/`: two bug-01 scenarios and index entries.

## Follow-ups (later tickets)

- Financial settlement, matching payment evidence to Orders or installments, and refund processing remain within Spec-06.
