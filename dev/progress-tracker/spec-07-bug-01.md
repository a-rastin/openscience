# Spec-07 / Bug-01: Concurrent invitations can still create cycles

[Bug-01](../code-review/spec-07/bug-01.md) · [Spec-07](../specs/spec-07.md)

**Status:** fixed

## What changed

- `attribute_invitation` locked only the inviter and invited Customer in primary-key order, so two concurrent transactions over disjoint Customers (for example B → C and D → A alongside A → B and C → D) could both pass cycle validation and together create a cycle. It now takes a transaction-scoped PostgreSQL advisory lock (`pg_advisory_xact_lock(7, 1)`) before loading the link and checking eligibility, serializing every invitation graph mutation. (`referrals/services.py`)
- Documented the reserved advisory lock namespace and key as module constants so future invitation graph mutations use the same locking protocol.
- Added the four-Customer concurrency regression that blocks invitation inserts, overlaps both requests, and verifies exactly one new invitation persists and no cycle forms. (`tests/tdd/spec07-bug01-test01.test.ts`, `tests/tdd/index.md`)

## Test evidence

- `tests/tdd/spec07-bug01-test01.test.ts` — Seeds A → B and C → D, forces B → C and D → A to overlap behind an invitation-insert trigger, and asserts both responses succeed while exactly one new invitation persists with no four-Customer cycle.

The Vitest scenario could not be executed locally because `.venv` and Docker are unavailable; the suite fails during global setup with `Missing .venv\bin\python; run uv sync first`. Implementation history includes failing-test commit `e082d61` and passing-fix commit `6deabcf`.

## Files and areas touched

- `referrals/services.py`: reserve the invitation graph advisory lock namespace and acquire the transaction-scoped advisory lock in `attribute_invitation`.
- `tests/tdd/spec07-bug01-test01.test.ts`, `tests/tdd/index.md`: concurrent disjoint invitation cycle regression and index entry.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-07-bug-01.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
