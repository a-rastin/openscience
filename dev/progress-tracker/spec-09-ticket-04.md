# Spec-09 / Ticket-04: Mark original files ready

[Ticket-04](../tickets/spec-09/ticket-04.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Managers can mark an accepted Order's available original delivery archive ready through the permission-checked `/admin/orders/order/<id>/ready/` view (`orders_order_mark_ready`) and `mark_order_ready` service. The action rejects unauthorized users, unavailable archives, stale versions, non-accepted Orders and conflicting retries without changing the Order, replays identical requests from the stored `mark_order_ready` ManagerAction, and commits the `ready_for_final_payment` transition without changing the Order version, one required Persian readiness notification obligation keyed `notification:order_ready:<reference>` and a redacted Manager audit entry in one row-locked transaction. An enqueue failure rolls back the state, notice and audit, while a later Telegram outage leaves the committed notice retryable through outbox retry; fresh retries after readiness cannot duplicate the notice. (`orders/services.py`, `orders/admin.py`, `orders/templates/admin/orders/order/mark_ready.html`, `orders/templates/admin/orders/order/change_form.html`)
- The Order admin wraps persistence errors from readiness as a retryable HTTP 503 response, and the readiness view and template keep the reviewed version and retry key visible for a safe retry. (`orders/admin.py`, `orders/templates/admin/orders/order/mark_ready.html`)
- Final Payment checkout and settlement release now select only available original delivery archives (`revision` null), so Stars and Wallet settlements each queue one release bound to the registered original archive reference and Order version even on replay, while revised archives cannot reopen Final Payment, trigger the original readiness notice or create another Referral Reward. `Configuration.optional_notifications_enabled` (`access/migrations/0009_configuration_optional_notifications_enabled.py`) verifies that the required readiness notice is still queued when optional notifications are disabled. (`payments/services.py`, `access/models.py`, `access/migrations/0009_configuration_optional_notifications_enabled.py`)

## Test evidence

The four PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment; each has a failing-test commit followed by its passing implementation commit. Three targeted Django pytest scenarios passed, the full pytest suite reported 155 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure, and Django found no migration drift.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket04-test01.test.ts`](../../tests/tdd/spec09-ticket04-test01.test.ts) | Before readiness, Final Payment and release are denied; an unavailable archive, a stale version and unauthorized actions are rejected without changing the Order. | `e7c0cd1` → `48231c2` |
| [`spec09-ticket04-test02.test.ts`](../../tests/tdd/spec09-ticket04-test02.test.ts) | A failed private mirror leaves readiness available, the owner sees the Persian ready status and fixed Quote balance, and exactly one required Persian notice is queued with optional notifications disabled. | `c1fdb2f` → `48231c2`, `9ab4e61` |
| [`spec09-ticket04-test03.test.ts`](../../tests/tdd/spec09-ticket04-test03.test.ts) | Readiness commits its transition, notice and audit atomically, rolls back on notice enqueue failure, retries after a Telegram outage and deduplicates repeated or concurrent actions. | `33a315c` → `48231c2`, `48fbb9b` |
| [`spec09-ticket04-test04.test.ts`](../../tests/tdd/spec09-ticket04-test04.test.ts) | Notice receipt and checkout approval never release bytes; Stars and Wallet settlements each queue one release bound to the original archive and version, and a revised archive reopens nothing. | `671dbaa` → `74c5581` |
| [`spec09-ticket04-test05.py`](../../tests/tdd/spec09-ticket04-test05.py) | Manager guards, readiness transition, required notice and redacted audit, notice enqueue rollback and outbox retry, Stars and Wallet release binding, and revised-archive non-reopening work at the Django seam. | `e578933` → `48231c2`, `9ab4e61`, `48fbb9b`, `74c5581` |

- `python -m pytest -q tests/tdd/spec09-ticket04-test05.py` passed (3 tests).
- `python -m pytest -q` reported 155 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npx vitest run tests/tdd/spec09-ticket04-test01.test.ts` through `test04.test.ts` could not run because Docker is unavailable in this environment.
