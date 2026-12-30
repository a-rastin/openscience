# Spec-05 / Ticket-01: Record Wallet credit and show balances

[Ticket-01](../tickets/spec-05/ticket-01.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added the `wallet` app with `WalletGrant`, `WalletLedgerEntry` and `WalletAllocation` models and migration `0001_initial`: grants persist Customer, unique source reference, positive whole-Star amount, offering scope snapshot and creation time; ledger entries persist signed nonzero Star amounts linked to their grant and Customer; allocations persist attempt reference, positive amount, status (`allocated`, `spent`, `released`) and creation time. Database constraints require positive grant and allocation amounts, nonzero ledger amounts and valid allocation statuses. (`wallet/models.py`, `wallet/migrations/0001_initial.py`, `wallet/apps.py`)
- Made ledger history immutable through model and queryset guards: existing entries reject `save()` and `delete()`, and bulk `update()`/`delete()` on `WalletLedgerEntry` raise errors. (`wallet/models.py`)
- Added `grant_credit` to validate positive whole-Star integer amounts, non-empty source references up to 255 characters and known offering scope keys, then atomically create the grant and signed ledger entry under a Customer row lock; replaying the same source returns the existing grant when Customer, amount and scope match, and conflicts otherwise. (`wallet/services.py`)
- Added `wallet_balance` to derive available credit from ledger entries minus currently allocated credit and `wallet_view` to render the Persian Wallet message with available and allocated amounts and the non-withdrawable explanation. Connected `/wallet` and `view:wallet` to the view and registered `wallet` in `INSTALLED_APPS`. (`wallet/services.py`, `access/views.py`, `openscience/settings.py`)
- Added five spec-05 ticket-01 scenarios and `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket01-test01.test.ts` — A new Customer sees zero available and zero allocated Wallet credit in Persian with the non-withdrawable explanation.
- `tests/tdd/spec05-ticket01-test02.py` — Grant credit persists owner, source, scope, time and signed ledger entry, and replaying the same source adds nothing.
- `tests/tdd/spec05-ticket01-test03.py` — Invalid grant amounts write no partial records while new credit preserves immutable ledger history.
- `tests/tdd/spec05-ticket01-test04.test.ts` — Wallet shows 60 available and 40 allocated from credited and reserved fixture after a restart.
- `tests/tdd/spec05-ticket01-test05.test.ts` — Wallet derives the Customer from the verified sender, checks membership and isolates balances.

Targeted Vitest run: `3 files / 3 tests passed`. Targeted pytest run: `9 passed`. Implementation history includes commits `995918b`, `053af66`, `5aa358e`, `2ba92a5`, `ae5df57`, `195abc9`, `f1c7c06` and `66cfe4b`.

## Files and areas touched

- `wallet/models.py`, `wallet/migrations/0001_initial.py`, `wallet/apps.py`: Wallet grant, ledger and allocation records, constraints and migration.
- `wallet/services.py`: grant validation, atomic grant and ledger writes, source replay handling, balance derivation and Persian Wallet view.
- `access/views.py`, `openscience/settings.py`: Wallet view routing and app registration.
- `tests/tdd/`: five spec-05 ticket-01 scenarios and index entries.
- `dev/changelog.md`, `changelog.md`, `dev/progress-tracker/spec-05-ticket-01.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Ticket-02 adds Manager credit and debit adjustments with reasons, audit entries, retry handling and concurrency checks.
- Later tickets add Discount Code issuance and redemption, allocation for installments, and spending or release of reserved credit.
