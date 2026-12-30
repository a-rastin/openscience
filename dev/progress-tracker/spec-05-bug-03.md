# Spec 05 / Bug 03 — Changed Wallet redemption retries could bypass conflict handling

[Review report](../code-review/spec-05/bug-03.md) · [Ticket 04](../tickets/spec-05/ticket-04.md) · [Spec 05](../specs/spec-05.md)

**Status** Fixed.

## What changed

- The [Bug 01 fix](spec-05-bug-01.md) already routed ordinary text retries to Wallet after a successful redemption cleared the prompt. Empty text and text beginning with `/` could still bypass the stored `wallet_redeem` mutation.
- Message dispatch now checks for a stored Wallet redemption retry before handling commands. The same Discount Code returns the original confirmation, and changed text under the same key returns HTTP 409 with `retry_key_conflict`. Fresh redemption messages still require an active Wallet prompt and nonempty text that does not start with `/`.

## Test evidence

- The [Vitest regression](../../tests/tdd/spec05-ticket04-test08.test.ts) posts to the private HTTP endpoint without a Telegram update ID, so it exercises Wallet retry handling directly. Before the fix, `/OTHER80` under the original key received a generic HTTP 200 acknowledgement. After the fix, the same code replayed the identical confirmation, a fresh key after prompt cleanup received the generic acknowledgement, and `OTHER80`, `/OTHER80`, `/wallet`, and empty text under the original key each returned HTTP 409 with `retry_key_conflict`.
- `npm test -- spec05-ticket04` passed all six test files and six tests. `.venv/bin/pytest -q tests/tdd/spec05-ticket04-test03.py tests/tdd/spec05-ticket04-test04.py` passed all four tests.

## Commit history

- `c46a3b8` adds the failing regression.
- `e863b78` checks Wallet redemption retries before command dispatch.
