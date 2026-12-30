# Spec-05 / Ticket-05: Reserve eligible credit for installments

[Ticket-05](../tickets/spec-05/ticket-05.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added `WalletReservation` with migration `0004_walletreservation_and_more`: each unique attempt reference records its Customer, installment kind, offering, amount due and Stars due, with Deposit/Final Payment and positive-amount constraints, and `WalletAllocation` gained a unique grant/attempt constraint. (`wallet/models.py`, `wallet/migrations/0004_walletreservation_and_more.py`)
- Added `reserve_installment_credit` to validate attempt references, known offerings, positive whole-Star amounts and Deposit or Final Payment kinds, rejecting top-ups and Revision fees; it locks the Customer, existing attempt and grants, selects eligible grants by fewest permitted offerings first with unrestricted counted shop-wide, then oldest grant and stable grant ID, allocates up to the amount due, and records the frozen split and Stars remainder without changing Quote or obligation terms. Resumed attempts return their original split even after new credit arrives, conflicting details or another Customer's attempt reference raise `ReservationConflict`, and PostgreSQL uniqueness races resolve to the committed result. (`wallet/services.py`)
- Extended the harness runner with `wallet-reserve` as the test caller until Payments owns live attempts. (`tests/harness/outbox_runner.py`)
- Added five spec-05 ticket-05 scenarios and `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket05-test01.test.ts` — With 80 thesis-writing-only credits and 100 unrestricted credits, reserving 120 for thesis writing allocates 80 and 40 and shows 120 allocated and 60 available with no spend.
- `tests/tdd/spec05-ticket05-test02.py` — Reservation prioritizes grants with the fewest permitted offerings, counts unrestricted as shop-wide, and breaks equal-scope ties by oldest grant then ascending grant ID.
- `tests/tdd/spec05-ticket05-test03.py` — A 425-Star installment with 100 eligible credits returns 325 Stars due, ineligible scope returns 425 due, sufficient credit returns zero due, the Quote and obligations stay unchanged, and top-ups and Revision fees are rejected without allocations.
- `tests/tdd/spec05-ticket05-test04.py` — Resuming an attempt after new credit returns the original split without another reservation, an unfunded attempt keeps its zero-credit split, and conflicting details or another Customer's attempt reference are rejected.
- `tests/tdd/spec05-ticket05-test05.test.ts` — Competing reservations and a Manager debit serialize under locks so available credit never goes negative and the ledger and allocations stay consistent.

Targeted Vitest run: `2 files / 2 tests passed`. Targeted pytest run: `5 passed`. Implementation history includes commits `3c3616e`, `ab647b4`, `9a576e6`, `34df78c` and `75a027a`.

## Files and areas touched

- `wallet/models.py`, `wallet/migrations/0004_walletreservation_and_more.py`: reservation record, constraints and unique grant/attempt allocation constraint.
- `wallet/services.py`: locked reservation, grant eligibility ordering, allocation capping, Stars remainder, idempotent resume and conflict rejection.
- `tests/harness/outbox_runner.py`, `tests/tdd/`: `wallet-reserve` test caller, five ticket-05 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-05-ticket-05.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Later tickets release unspent reservations on valid cancellation or expiry, spend reservations on settlement, and reverse them with compensating entries linked to original grants.
- Payments continues to own live attempts, invoices and top-ups.
