# Spec-11 / Ticket-06: Adjust Wallet credit

[Ticket-06](../tickets/spec-11/ticket-06.md) · [Spec-11](../specs/spec-11.md)

**Status:** implemented

## What changed

- Manager Wallet credits now apply to outstanding debits on the Customer's existing grants oldest-first, under Customer and grant locks, before opening a new unrestricted `manager-adjustment:<correlation_key>` grant with any remainder. A credit correcting a debit therefore posts a compensating ledger entry against the original grant and keeps the original ledger entry, grant reference and offering scope. (`wallet/services.py`)
- Debits still reject amounts above available unallocated credit so reserved allocations stay intact, and the existing adjustment validation, stale-version response, idempotent retry matching and redacted audit rollback behavior cover the completed flow. (`wallet/services.py`)
- Added four ticket-06 scenarios and `tests/tdd/index.md` entries covering reserved-credit debits and compensating credit, adjustment validation and original grant references, redacted audit tracing with rollback on audit failure, and retries, conflicts, stale latest-balance responses and racing debits. (`tests/tdd/`)

## Test evidence

The four ticket-06 scenarios cover a Manager debit rejected while 80 Stars are reserved, a 20-Star debit leaving 80 allocated and zero available, release restoring 80 available, and a compensating 20-Star credit keeping the original grant, offering scope and ledger entries; blank reasons and non-positive, fractional or non-numeric amounts rejected without changes while a compensating credit retains the original ledger entry and grant; a redacted audit entry tracing Manager, Customer, time, reason, correlation key and before/after balances while a forced audit failure rolls back credit and debit and returns 503 without leaking details; and identical retry replay committing once, changed input conflicting with 409, a stale edit returning the latest balance and version, and racing debits committing one effect without overspend. Targeted Django pytest passed (4 tests); the full pytest suite reported 241 passed and the same 4 pre-existing failures: the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure. Django found no migration drift. The PostgreSQL Vitest scenarios (`spec11-ticket06-test01.test.ts` through `spec11-ticket06-test04.test.ts`) could not run locally because Docker is unavailable in this environment.

| Scenario | Verified behavior | Test -> implementation |
| --- | --- | --- |
| [`spec11-ticket06-test01.test.ts`](../../tests/tdd/spec11-ticket06-test01.test.ts), [`spec11-ticket06-test01.py`](../../tests/tdd/spec11-ticket06-test01.py) | A Manager debit is rejected while 80 Stars are reserved, a 20-Star debit leaves 80 allocated and zero available, releasing the reservation restores 80 available, and a compensating 20-Star credit keeps the original grant and ledger entry. | `bf7389b` -> `b98a66e` |
| [`spec11-ticket06-test02.test.ts`](../../tests/tdd/spec11-ticket06-test02.test.ts), [`spec11-ticket06-test02.py`](../../tests/tdd/spec11-ticket06-test02.py) | Blank reasons and zero, negative, fractional or non-numeric amounts are rejected without changes, and a compensating credit keeps the original ledger entry and grant references. | `d6120f9` -> `b98a66e` |
| [`spec11-ticket06-test03.test.ts`](../../tests/tdd/spec11-ticket06-test03.test.ts), [`spec11-ticket06-test03.py`](../../tests/tdd/spec11-ticket06-test03.py) | The adjustment audit traces the Manager, Customer, time, reason, correlation key and redacted before/after balances, and a failed audit write rolls back credit and debit with no grant, ledger, version or balance change. | `e027af2` -> existing `adjust_wallet` audit path |
| [`spec11-ticket06-test04.test.ts`](../../tests/tdd/spec11-ticket06-test04.test.ts), [`spec11-ticket06-test04.py`](../../tests/tdd/spec11-ticket06-test04.py) | Identical retries commit once, changed input under the same key conflicts, a stale version shows the latest balance and version, and racing debits let only one succeed without overspend. | `cff0e9b` -> existing `adjust_wallet` locked path |

- `python -m pytest -q tests/tdd/spec11-ticket06-test01.py tests/tdd/spec11-ticket06-test02.py tests/tdd/spec11-ticket06-test03.py tests/tdd/spec11-ticket06-test04.py` passed (4 tests).
- `python -m pytest -q` reported 241 passed and 4 pre-existing failures: three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- The PostgreSQL Vitest scenarios could not run locally because Docker is unavailable in this environment.
