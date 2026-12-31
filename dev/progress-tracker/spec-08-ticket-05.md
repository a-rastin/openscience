# Spec-08 / Ticket-05: Restore declined Deposit Wallet allocations

[Ticket-05](../tickets/spec-08/ticket-05.md) · [Spec-08](../specs/spec-08.md)

**Status:** implemented

## What changed

- `reverse_allocation_credit` restores one spent `WalletAllocation` under Customer and allocation locks by posting a positive compensating `WalletLedgerEntry` linked to the original grant and allocation, leaving the original spend entries and grant offering scope intact. Replaying the same reversal returns the existing compensating entry and posts nothing extra, while unspent or foreign allocations are rejected. (`wallet/services.py`)
- Refund work now materializes Wallet allocation portions with their amount and original allocation link alongside Telegram receipt portions. The worker restores pending Wallet portions through the existing Wallet reversal, commits each compensating entry with the portion's `completed` status and ledger evidence (`ledger_entry_id`, grant, allocation and amount) in one transaction, and rolls both back on an evidence write failure before retrying. Receipt-linked external portions remain pending without a Telegram call, the work stays pending with its lease cleared, and the Deposit obligation is marked `refunded` only when every portion completed and their amounts sum to the obligation. (`outbox/refunds.py`, `outbox/worker.py`)
- `refund_progress` derives completed and remaining amounts from the refund work's portions and declared Deposit total. Customer Order detail and history show completed or pending-with-remaining refund status, Order Manager review detail shows restored amounts with per-portion ledger entry IDs, and the read-only outbox work and refund-portion admin pages show source, amount, status and ledger evidence. (`outbox/refunds.py`, `orders/services.py`, `access/views.py`, `orders/admin.py`, `outbox/admin.py`)

## Test evidence

Four targeted pytest scenarios passed and the full pytest suite reported 130 passed with only the pre-existing Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`. No migration drift was detected with `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings`. The ticket-05 PostgreSQL Vitest scenario could not run because Docker failed to start PostgreSQL in this environment (`Failed to start PostgreSQL`).

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec08-ticket05-test01.test.ts`](../../tests/tdd/spec08-ticket05-test01.test.ts) | An 850-Star thesis Order with a 425-Star Deposit funded by 100 thesis-only and 325 unrestricted credits restores both grants after decline while preserving original spends and allocation references; 425 is available and only 325 is eligible for a proposal; the Wallet-only refund completes at 425 with no Telegram refund, the Deposit obligation becomes `refunded`, and Customer detail/history plus Manager outbox display show completion and ledger evidence. | `54f53ac` → `1315b67` |
| [`spec08-ticket05-test02.py`](../../tests/tdd/spec08-ticket05-test02.py) | A failed completion-evidence write rolls back the compensating ledger entries and leaves the portions pending and the work reclaimable; retry restores 100 and 325 once, records both ledger entry IDs, marks the obligation `refunded`, and replay adds no credit or entries. | `0611a26` → `126ee8b` |
| [`spec08-ticket05-test03.py`](../../tests/tdd/spec08-ticket05-test03.py) | For 100 restricted credits plus 325 external Stars, the worker restores only the Wallet portion (100) with ledger evidence and leaves the 325-Star receipt portion pending without calling Telegram, the work pending with its lease cleared, the obligation paid and the Order declined; Customer detail shows pending with 325 remaining and Manager outbox display shows restored and pending portions separately. | `692c8e3` → `7078687` |
| [`spec08-ticket05-test04.py`](../../tests/tdd/spec08-ticket05-test04.py) | The Order Manager review detail renders the restored 425 Stars and the compensating ledger entry ID from the completed refund portion. | `1333fc6` → `ea8c01e` |
| [`spec08-ticket05-test05.py`](../../tests/tdd/spec08-ticket05-test05.py) | The Manager outbox work page and Order change page both render the restored amount and ledger entry ID from the completed Wallet refund portion. | `e07cf35` → `ea8c01e`, `1315b67` |

- `python -m pytest -q tests/tdd/spec08-ticket05-test02.py tests/tdd/spec08-ticket05-test03.py tests/tdd/spec08-ticket05-test04.py tests/tdd/spec08-ticket05-test05.py` passed (4 tests).
- `python -m pytest -q` reported 130 passed and the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows encoding failure.
- `npx vitest run tests/tdd/spec08-ticket05-test01.test.ts` could not start PostgreSQL because Docker is unavailable in this environment.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` reported no changes detected.
