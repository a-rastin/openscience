# Spec-05 / Ticket-06: Release reservations and protect allocated credit

[Ticket-06](../tickets/spec-05/ticket-06.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added `CreditRelease` and `release_installment_credit` to release unspent installment allocations under Customer, reservation and allocation locks: validates attempt references, rejects unknown reservations with `InvalidReservation` and another Customer's attempt with `ReservationConflict`, transitions only `allocated` allocations to `released`, returns the released total and refreshed balance, replays as a zero release, and leaves `spent` allocations, other attempts, grants and ledger entries untouched. (`wallet/services.py`)
- Extended the harness runner with `wallet-release` as the test caller until Payments owns cancellation and expiry decisions. (`tests/harness/outbox_runner.py`)
- Added five spec-05 ticket-06 scenarios and `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket06-test01.test.ts` — With 80 thesis-writing-only and 40 unrestricted credits reserved from 180 total, a Manager deduction of 61 fails while 120 is reserved, both allocations and 60 available stay intact, and cancellation before approval restores 180 available and zero allocated while retaining the 80 restricted and 100 unrestricted grants.
- `tests/tdd/spec05-ticket06-test02.test.ts` — Expiry before approval on a separate final-payment attempt restores 180 available and zero allocated with the same restricted and unrestricted grants and no new grant or ledger entry.
- `tests/tdd/spec05-ticket06-test03.py` — Replaying cancellation or expiry releases nothing twice, leaves another attempt's allocation intact and the ledger unchanged; an unfunded reservation releases zero and creates nothing.
- `tests/tdd/spec05-ticket06-test04.py` — A late release on a settled allocation with spent status and spend entries releases nothing, and a pending allocation from another attempt remains intact.
- `tests/tdd/spec05-ticket06-test05.test.ts` — Racing a 120-Star reservation and a 61-Star deduction against 180 yields a valid serial outcome where the deduction fails at 409 or succeeds first for a 119-Star allocation, with no negative balance, overwritten allocation or lost debit.

Targeted Vitest run: `3 files / 3 tests passed`. Targeted pytest run: `3 passed`. Implementation history includes commits `7164ae8`, `c8829a6`, `f916eb3`, `536e63a`, `20487fa` and `df2b9ca`.

## Files and areas touched

- `wallet/services.py`: `CreditRelease` result and locked, idempotent reservation release that only transitions allocated reservations.
- `tests/harness/outbox_runner.py`, `tests/tdd/`: `wallet-release` test caller, five ticket-06 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-05-ticket-06.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Payments still owns the decision to cancel or expire a live installment attempt and call the Wallet release action.
- Later tickets spend reservations on settlement and reverse them with compensating entries linked to original grants.
