# Spec-08 / Ticket-04: Decline reviewed Orders and initiate refunds

[Ticket-04](../tickets/spec-08/ticket-04.md) · [Spec-08](../specs/spec-08.md)

**Status:** implemented

## What changed

- Managers can decline an Order awaiting review from the Order admin page. The page requires Manager change permission, and `decline_order` locks the Order row, requires `awaiting_review` state, a settled Deposit obligation and the reviewed version. It rejects Orders before settlement or after acceptance, returns the latest state and version on stale reviews without opening a refund, sets `declined`, increments `version`, deletes pending title-edit prompts and removes the Order from review. The Customer sees «ردشده» with «بازپرداخت: در انتظار» in detail and history, title editing returns 409 `title_locked`, and Final Payment is unavailable while the Quote, settlement history and invitation attribution remain unchanged. (`orders/services.py`, `orders/admin.py`, `orders/templates/admin/orders/order/decline_order.html`, `orders/templates/admin/orders/order/change_form.html`, `access/views.py`)
- Declining records one pending `RefundPortion` per original spent `WalletAllocation` (linked to the allocation and its amount) and one per original `PaymentReceipt` (linked to the receipt, its charge ID and amount). Partial unique constraints allow only one refund portion per allocation and per receipt, and single-source Deposits create only the applicable portion. (`orders/services.py`, `outbox/models.py`, `outbox/migrations/0009_refund_portion_sources.py`)
- The Order decision, version change, redacted `decline_order` Manager audit entry, refund portions and one `refund` outbox request keyed `refund:<order.reference>:v<version>` commit in one transaction. Identical retries with the same correlation key return the original decision, changed input or a fresh key returns 409 without duplicate work, portions or audit, audit or work persistence failure rolls back all changes, and racing acceptance against decline serializes on the Order row so exactly one decision and its side effect commit while the loser reports the latest state and version. (`orders/services.py`)

## Test evidence

The five Vitest scenarios and two pytest rollback scenarios cover the decline acceptance criteria. All new Vitest scenarios and the existing spec-08 Vitest suite passed against isolated PostgreSQL (17 files, 17 tests). The two ticket-04 rollback scenarios passed in isolation and with the full suite; the full pytest suite reported 126 passed and only the pre-existing Windows cp1252 failure in `tests/tdd/spec04-ticket08-test05.py`.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec08-ticket04-test01.test.ts`](../../tests/tdd/spec08-ticket04-test01.test.ts) | A Manager declines a settled Order from the dashboard; one redacted audit entry and one refund work are recorded, the Customer sees declined status with a pending refund, the Order leaves review, title editing and Final Payment are refused, and Quote, receipt and existing attempts are preserved. | `ff5afd7` → `bd270b7` |
| [`spec08-ticket04-test02.test.ts`](../../tests/tdd/spec08-ticket04-test02.test.ts) | Decline requires a Manager, rejects unpaid and already-accepted Orders, returns the latest version for a stale review and opens no refund or audit before a fresh decline commits. | `239c661` → `bd270b7` |
| [`spec08-ticket04-test03.test.ts`](../../tests/tdd/spec08-ticket04-test03.test.ts) | A 425-Star Deposit funded by two spent allocations (60 and 40) and a 325-Star receipt records three pending portions linked to their original sources, enforces uniqueness per source, and creates only the applicable portion for single-source Deposits. | `340853e` → `bd270b7` |
| [`spec08-ticket04-test04.test.ts`](../../tests/tdd/spec08-ticket04-test04.test.ts) | Replaying a decline returns the original decision with one audit, work and portion set; changed input and a fresh key after decline are rejected without duplicate effects. | `1c5759d` → `bd270b7` |
| [`spec08-ticket04-test05.py`](../../tests/tdd/spec08-ticket04-test05.py) | Audit failure and work failure each roll back the Order state/version, audit, work and portions, leaving the Order editable, and a later retry with the original key succeeds with one audit, one refund work and two portions. | `85be653` → `bd270b7` |
| [`spec08-ticket04-test06.test.ts`](../../tests/tdd/spec08-ticket04-test06.test.ts) | Racing acceptance and decline on one version commits exactly one decision with its audit entry and side effect: decline first opens a refund and rejects acceptance, while acceptance first sets a deadline and rejects decline without a refund. | `7a185b0` → `bd270b7` |

- `npm test -- tests/tdd/spec08-*.test.ts` passed (17 files, 17 tests), including `spec08-ticket04-test01`, `02`, `03`, `04`, and `06`.
- `python -m pytest -q tests/tdd/spec08-ticket04-test05.py` passed (2 tests).
- `python -m pytest -q` reported 126 passed and only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows encoding failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` reported no migration drift.
