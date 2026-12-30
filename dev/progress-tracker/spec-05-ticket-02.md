# Spec-05 / Ticket-02: Adjust Wallet credit as a Manager

[Ticket-02](../tickets/spec-05/ticket-02.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added `Customer.wallet_version` with migration `0007_customer_wallet_version` to reject stale dashboard adjustments and expose the latest version for retry. (`access/models.py`, `access/migrations/0007_customer_wallet_version.py`)
- Added `ManagerAction.reason` with migration `0002_manageraction_reason` and registered it in the read-only Manager audit list. (`audit/models.py`, `audit/migrations/0002_manageraction_reason.py`, `audit/admin.py`)
- Added `adjust_wallet` to validate positive whole-Star credit and debit amounts, required reasons, correlation keys and last-seen versions; lock the Customer row; credit a new grant with a `manager-adjustment:<correlation_key>` source or debit only unallocated credit across existing grants with signed ledger entries; write a redacted `ManagerAction` containing manager, Customer, time, reason, correlation key and before/after Wallet versions and balances in the same transaction; replay identical retries once; reject changed input under the same key and reject stale versions with the latest version; roll back all Wallet records when the audit write fails; preserve existing allocations. (`wallet/services.py`)
- Added a Manager Customer dashboard record showing available and allocated Wallet credit and an adjustment view that requires Manager change permission, renders the Wallet adjustment form and returns validation, conflict, stale and insufficient-credit responses without changing the balance. (`access/admin.py`, `access/templates/admin/access/customer/`)
- Registered Wallet grants, ledger entries and allocations, plus Manager audit actions, as read-only dashboard history with add, change and delete disabled. (`wallet/admin.py`, `audit/admin.py`)
- Added nine spec-05 ticket-02 scenarios and `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket02-test01.test.ts` — A signed-in Manager credits 100 Stars with a reason, the Customer sees 100 available, and the ledger grant and redacted Manager audit trace the adjustment.
- `tests/tdd/spec05-ticket02-test02.test.ts` — A signed-in Manager deducts 40 Stars after a 100-Star credit with a reason, the Customer sees 60 available, and the ledger shows +100 and −40 with audit before/after versions.
- `tests/tdd/spec05-ticket02-test03.py` — Unauthorized users and blank reasons, zero or fractional amounts and missing versions leave balance and history unchanged.
- `tests/tdd/spec05-ticket02-test04.py` — Retrying the same adjustment key applies once while changed amount, reason, actor or version under that key is rejected.
- `tests/tdd/spec05-ticket02-test05.py` — Wallet grant, ledger and Manager audit history reject dashboard edit, add and delete attempts.
- `tests/tdd/spec05-ticket02-test06.py` — An audit write failure rolls back credit and debit adjustments without partial grants, ledger entries or version changes.
- `tests/tdd/spec05-ticket02-test07.py` — A stale direct adjustment raises `AdjustmentStale` with the latest version, and the dashboard returns 409 showing the latest version without writing.
- `tests/tdd/spec05-ticket02-test08.py` — A deduction cannot consume allocated credit; a 61-Star debit fails against 60 available, a 60-Star debit succeeds, and the 40-Star allocation stays intact.
- `tests/tdd/spec05-ticket02-test09.test.ts` — Two racing 60-Star deductions against 100 available let exactly one succeed and leave 40 available.

Targeted Vitest run: `3 files / 3 tests passed`. Targeted pytest run: `6 passed`. Implementation history includes commits `19238b9`, `235a6a2`, `18dd5fd`, `b990369`, `848c0e5`, `8efee1c`, `e2d06bb`, `6e3d5e2`, `cbc1885`, `25ad419`, `5e6dcc4`, `20e6764`, `3133baa`, `cf4f911` and `7b6f63c`.

## Files and areas touched

- `access/models.py`, `access/migrations/0007_customer_wallet_version.py`: Customer Wallet version for stale-edit detection.
- `audit/models.py`, `audit/migrations/0002_manageraction_reason.py`, `audit/admin.py`: adjustment reason in Manager audit history.
- `wallet/services.py`: locked, idempotent credit and debit adjustments, unallocated-credit enforcement, atomic audit writes and conflict/stale responses.
- `wallet/admin.py`: read-only grant, ledger and allocation history.
- `access/admin.py`, `access/templates/admin/access/customer/`: Manager Customer Wallet view and adjustment form.
- `tests/tdd/`: nine spec-05 ticket-02 scenarios and index entries.
- `dev/changelog.md`, `changelog.md`, `dev/progress-tracker/spec-05-ticket-02.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Ticket-03 adds Manager Discount Code issuance with optional deadlines and offering scope.
- Later tickets add Discount Code redemption through intake and Wallet, allocation for installments, and spending or release of reserved credit.
