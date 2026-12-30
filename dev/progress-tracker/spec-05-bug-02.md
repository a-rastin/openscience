# Spec 05 / Bug 02 — Concurrent issuance could create duplicate Discount Codes

[Review report](../code-review/spec-05/bug-02.md) · [Ticket 03](../tickets/spec-05/ticket-03.md) · [Spec 05](../specs/spec-05.md)

**Status** Fixed.

## What changed

- Issuance checked for duplicates with Django’s `iexact` lookup, but the database compared codes case-sensitively. Two Managers could pass the check concurrently and save case variants that redemption would treat as the same code.
- PostgreSQL now enforces a unique constraint on `Upper("code")`, matching Django’s `iexact` comparison on PostgreSQL and preserving submitted casing. The Manager dashboard returns HTTP 409 with a duplicate-code message if the database rejects a concurrent submission.
- Migration `wallet.0006` rolls back if existing Discount Codes collide under `Upper("code")`, leaving the existing rows intact.

## Test evidence

- The [Vitest regression](../../tests/tdd/spec05-ticket03-test08.test.ts) waits until both Manager requests have passed their duplicate checks before letting them write. Before the fix, both case variants were saved. After the fix, exactly one submitted variant was saved with its original casing and 80-Star amount. The successful request returned HTTP 302 and the conflicting request returned HTTP 409 with the duplicate-code message.
- `npm test -- tests/tdd/spec05-ticket03` passed all four Ticket 03 Vitest tests. The regression was also among 20 passing files in the full Spec 05 Vitest run, which had one failing Wallet allocation test file. All 36 Spec 05 pytest tests passed, and Django found no migration drift.

## Commit history

- `a05df33` adds the failing concurrency regression.
- `e128481` enforces case-insensitive Discount Code uniqueness and handles the dashboard conflict.
