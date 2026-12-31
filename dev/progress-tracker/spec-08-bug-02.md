# Spec-08 / Bug-02: Incomplete Telegram history can trigger an incorrect refund retry

[Bug-02](../code-review/spec-08/bug-02.md) · [Spec-08](../specs/spec-08.md)

**Status:** fixed

## What changed

- Uncertain refund reconciliation called Telegram `getStarTransactions` once and treated the single page as the full history. When the original payment appeared without its negative refund transaction, the classifier returned `not_applied`, permitting another refund request even though the refund sat on a later page. While investigating, the default limit is 100 and the classifier now requires complete history before concluding `not_applied`. (`outbox/refunds.py`)
- The worker now detects whether the Telegram transaction getter supports `offset`/`limit` (or keyword arguments), pages through results in batches of 100 until a short page, and treats a full page from a non-paginated getter or a repeated page as incomplete history. `classify_refund_transactions` accepts `history_complete` and returns `inconclusive` for incomplete histories, so the work remains `uncertain` and is verified again later instead of resending a refund. (`outbox/worker.py`, `outbox/refunds.py`)
- Added two pytest regressions covering a refund found on the second page and a capped transaction history that must stay uncertain. (`tests/tdd/spec08-bug02-test01.py`)

## Test evidence

- `tests/tdd/spec08-bug02-test01.py` — First, a timed-out refund whose negative transaction is the 101st entry paginates to the second page, records confirmation evidence, marks the portion and obligation `refunded` and sends one refund request. Second, a Telegram adapter capped at one full page keeps the portion and obligation unchanged as `uncertain` without a second refund request.

Targeted pytest run: `2 passed`. Full pytest suite: `142 passed, 1 failed` with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. The PostgreSQL Vitest suite was not run for this fix. Implementation history includes failing-test commit `7e82bfe` and passing-fix commit `0780c18`.

## Files and areas touched

- `outbox/worker.py`: paginated `getStarTransactions` retrieval and complete-history detection.
- `outbox/refunds.py`: require complete history before classifying a refund as `not_applied`.
- `tests/tdd/spec08-bug02-test01.py`: pagination and incomplete-history regressions.
- `changelog.md`, `dev/progress-tracker/spec-08-bug-02.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
