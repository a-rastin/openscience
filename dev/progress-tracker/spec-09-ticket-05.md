# Spec-09 / Ticket-05: Deliver paid files and support retrieval

[Ticket-05](../tickets/spec-09/ticket-05.md) · [Spec-09](../specs/spec-09.md)

**Status:** implemented

## What changed

- Paid Orders deliver the stored original archive through one shared Delivery interface. `deliver_order_archive` row-locks the Order and verifies version, owning Customer, paid Final Payment obligation, delivery-archive purpose, retention availability, private-root containment, size, SHA-256 checksum and fresh public-channel membership before uploading the exact verified bytes to the owning Customer in private chat. Departure keeps `file_release` work `waiting_for_membership` without sending bytes and offers a Persian rejoin action through the existing membership response; an inconclusive membership check leaves the work pending for retry; definite Telegram failures leave the paid work pending without delivery evidence; and a failed or exhausted staff mirror does not prevent Customer delivery. (`orders/delivery.py`, `outbox/worker.py`, `access/views.py`)
- A confirmed send records one `DeliverySend` with the original `FileReference`, target version, recipient Telegram ID, message ID and Telegram's UTC timestamp, marks the `paid_awaiting_delivery` Order delivered, and exposes `first_confirmed_original_delivery` for Revision eligibility so the Telegram timestamp, not the worker clock, starts eligibility and replaying completed work preserves the evidence. (`orders/models.py`, `orders/migrations/0021_deliverysend.py`, `orders/delivery.py`)
- Customers retrieve retained archives through Order detail's Persian retrieval button and the `file:` private action, which reuses the queued `file_release` work through the same Delivery interface. Concurrent retrieval and queued release serialize under the Order lock and never duplicate the initial send; replays report already-delivered; wrong owner, wrong Order or version, unpaid obligation, non-delivery document, unavailable or deleted file and checksum mismatch are rejected without sending bytes. (`orders/services.py`, `access/views.py`, `orders/delivery.py`, `bot/handlers.py`)

## Test evidence

The five PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment; each has a failing-test commit followed by its passing implementation commit. The targeted Django pytest scenario passed (6 tests), the full pytest suite reported 161 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure, and Django found no migration drift.

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [`spec09-ticket05-test01.test.ts`](../../tests/tdd/spec09-ticket05-test01.test.ts) | Settling Final Payment through private HTTP queues private delivery; leaving the channel sends nothing and keeps paid work awaiting delivery with a Persian rejoin action, and an inconclusive membership check blocks sending and retries. | `d716378` → `5c7f99f` |
| [`spec09-ticket05-test02.test.ts`](../../tests/tdd/spec09-ticket05-test02.test.ts) | Rejoining and retrieving the pending version sends after a fresh membership check to the owning Customer in private chat, and concurrent retrieval and queued release never duplicate the initial successful send. | `207b1f1` → `5c7f99f`, `1f06500` |
| [`spec09-ticket05-test03.test.ts`](../../tests/tdd/spec09-ticket05-test03.test.ts) | Automatic release and retrieval reject a different owner, wrong Order or version, unpaid obligation, non-delivery document, unavailable or deleted file and checksum mismatch; altered stored bytes never leave storage for Telegram. | `98f62c5` → `5c7f99f`, `a73c5ef` |
| [`spec09-ticket05-test04.test.ts`](../../tests/tdd/spec09-ticket05-test04.test.ts) | A definite send failure keeps paid work pending without delivery evidence and retries under background work rules, while a failed staff mirror cannot prevent Customer send. | `e5ed006` → `5c7f99f` |
| [`spec09-ticket05-test05.test.ts`](../../tests/tdd/spec09-ticket05-test05.test.ts) | The sent ZIP matches the Manager upload byte for byte; only Telegram confirmation marks the Order delivered and records the original version, recipient, message ID and Telegram UTC timestamp, a different worker clock does not determine eligibility, and replay preserves evidence. | `011e7db` → `5c7f99f`, `a39fa74` |
| [`spec09-ticket05-test06.py`](../../tests/tdd/spec09-ticket05-test06.py) | Membership waiting and inconclusive-check retry, retrieval once and Order-detail action, rejected or tampered targets, definite failure retry, mirror independence, and Telegram-timestamp delivery evidence work at the Django seam. | `f5f3f2d` |

- `python -m pytest -q tests/tdd/spec09-ticket05-test06.py` passed (6 tests).
- `python -m pytest -q` reported 161 passed with only the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes.
- `npx vitest run tests/tdd/spec09-ticket05-test01.test.ts` through `test05.test.ts` could not run because Docker is unavailable in this environment.
