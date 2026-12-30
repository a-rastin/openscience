# Spec-05 / Ticket-07: Spend and reverse Wallet credit

[Ticket-07](../tickets/spec-05/ticket-07.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added `WalletLedgerEntry.allocation` plus `unique_wallet_spend_per_allocation` and `unique_wallet_reversal_per_allocation` partial unique constraints through migration `0005_walletledgerentry_allocation_and_more`, so each allocation has at most one negative spend entry and one positive reversal entry. (`wallet/models.py`, `wallet/migrations/0005_walletledgerentry_allocation_and_more.py`)
- Added `CreditSpend`, `CreditReversal` and `AllocationConflict`. `spend_installment_credit` validates reservation ownership under Customer, reservation and allocation locks, rejects non-allocated states, posts signed negative ledger entries linked to the original grants and allocations, marks allocations spent, replays as zero spend under a different retry key, and never spends released credit. (`wallet/services.py`)
- Added `reverse_installment_credit` to reject unspent or released allocations, post compensating positive entries linked to the original grants and allocations, preserve prior ledger entries and grant offering scope, and replay as zero reversal so restored credit returns once. (`wallet/services.py`)
- Extended the harness runner with `wallet-spend` as the test caller until Payments owns settlement decisions, and added five spec-05 ticket-07 scenarios with `tests/tdd/index.md` entries. (`tests/harness/outbox_runner.py`, `tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket07-test01.test.ts` — Reservation alone posts no spend; settling 120 Stars posts −80 and −40 entries against the original thesis-only and unrestricted allocations and grants, shows 60 available and 0 allocated in the Persian Wallet view, and leaves the ledger grant entries intact.
- `tests/tdd/spec05-ticket07-test02.py` — Partial (100 credit, 325 Stars due) and full (120 credit) settlements commit as spent allocations with negative ledger entries; rolling back an enclosing settlement leaves the reservation, allocation and balance unchanged with no spend committed.
- `tests/tdd/spec05-ticket07-test03.py` — Replaying settlement with a different retry key posts no second spend; released allocations cannot be spent and unspent allocations cannot be reversed, leaving allocations, ledger and balances unchanged.
- `tests/tdd/spec05-ticket07-test04.py` — After the Discount Code deadline, reversal posts +80 and +40 entries linked to the original grants and allocations, preserves the original entries, restores 180 available, and replaying reversal restores nothing extra.
- `tests/tdd/spec05-ticket07-test05.py` — After reversal, a proposal reserves only the 100 unrestricted credits while thesis writing can use the restored 80 credit and 40 unrestricted; Quote and installment amounts stay fixed.

Targeted Vitest run: `4 files / 4 tests passed` (ticket-07 scenario plus ticket-06 scenarios). Targeted pytest run: `13 passed` across ticket-05 through ticket-07 scenarios. Implementation history includes commits `9308d16`, `4a85733`, `35d85b6`, `0f4388f`, `c56758c`, `0c46094`, `14cacb5` and `0633be2`.

## Files and areas touched

- `wallet/models.py`, `wallet/migrations/0005_walletledgerentry_allocation_and_more.py`: allocation link and per-allocation spend/reversal uniqueness constraints.
- `wallet/services.py`: `CreditSpend`, `CreditReversal`, `AllocationConflict`, locked idempotent spend and compensating reversal linked to original grants and allocations.
- `tests/harness/outbox_runner.py`, `tests/tdd/`: `wallet-spend` test caller, five ticket-07 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-05-ticket-07.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Payments still owns settlement attempts, decisions to invoke spend and reversal, and external refunds.
- Order transitions after settlement or reversal belong to their owning modules.
