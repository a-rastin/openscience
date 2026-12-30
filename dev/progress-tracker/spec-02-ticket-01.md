# Spec-02 / Ticket-01: Persist and resume Telegram updates

[Ticket-01](../tickets/spec-02/ticket-01.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Added the `UpdateInbox` model and migration `0004_updateinbox` storing unique Telegram `update_id`, sender, Customer, payload, result, result status, creation time and completion time, with a `(customer, update_id)` index. (`access/models.py`, `access/migrations/0004_updateinbox.py`)
- Added durable inbox processing in `access.inbox.receive_and_process`: the receipt commits before processing, completed updates return their stored result, and the processing mutation and result commit together so a failed transaction leaves the update pending. Expected `APIException` outcomes are stored as completed results; unexpected failures return 503 `temporary_failure` with `retry_with_same_request`. (`access/inbox.py`)
- Wired the private update endpoint to parse numeric `update_id` from the body or `X-Telegram-Update-Id`, reject invalid values with 400 `invalid_update_id`, and route updates with an ID through the inbox while keeping ID-less requests on the direct dispatch path. (`access/views.py`)
- Enforced per-Customer ordering: a later same-Customer update returns 202 `pending` with `X-Telegram-Update-Status: pending` while an earlier update is unfinished, a transaction-scoped advisory lock serializes same-Customer processing, and updates for other Customers proceed independently. (`access/inbox.py`)
- Routed `pre_checkout_query` synchronously outside the per-Customer pending gate and stored its `{ok: true}` result, while leaving checkout validation to Spec-06. (`access/inbox.py`, `access/views.py`)
- Added `UpdatePoller` and replaced `aiogram.Dispatcher` polling with it: the poller forwards update IDs and sender IDs, processes non-pre-checkout updates as concurrent tasks, retries pending or failed updates after a short delay, and keeps the Telegram offset at the smallest unfinished update ID until all received updates complete. (`bot/poller.py`, `bot/main.py`, `bot/backend.py`, `bot/handlers.py`)
- Added `handle_pre_checkout_query` to answer Telegram's pre-checkout query from the backend response and answer `ok=false` on errors or incomplete responses. (`bot/handlers.py`)
- Added a harness control endpoint to restart Django mid-scenario for restart ordering tests. (`tests/harness/global-setup.ts`)
- Recorded rationale for durable replay, per-Customer gating, synchronous pre-checkout, and poll-offset gating. (`dev/why/updates.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket01-test01.test.ts` — Redelivering an update after a lost response returns the stored title edit result and leaves the Order version at 2.
- `tests/tdd/spec02-ticket01-test02.test.ts` — A failed title-edit transaction leaves the inbox row pending and the Order unchanged; retrying commits the edit once and replay returns the stored result.
- `tests/tdd/spec02-ticket01-test03.test.ts` — While one Customer's update is interrupted, another Customer completes, a later same-Customer update returns 202 pending without mutating its Order, and after restarting Django the earlier then later updates complete in order.
- `tests/tdd/spec02-ticket01-test06.test.ts` — A pre-checkout query completes and stores `{ok: true}` while an earlier update for the same Customer is stalled.
- `tests/tdd/spec02-ticket01-test04.py` — aiogram receives updates 101 and 103, forwards update IDs and senders, holds the offset at 101 while 101 is unfinished, and advances to 104 only after 101 completes.
- `tests/tdd/spec02-ticket01-test05.py` — A stalled update does not block a new message or synchronous pre-checkout, and the offset advances to 204 after the stalled update completes.

All six scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `access/`: `UpdateInbox` model and migration, durable receipt/result replay, per-Customer ordering gate, pre-checkout bypass, update ID parsing and private endpoint routing.
- `bot/`: `UpdatePoller`, update ID and sender forwarding, pending/failed handling, synchronous pre-checkout handler and registration in `main`.
- `tests/harness/`, `tests/tdd/`: restart control endpoint, six ticket-01 scenarios and index entries.
- `dev/why/`: update inbox and polling rationale records and index update.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-01.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Add explicit retry keys bound to actor, action and input, changed-input conflict rejection, and stale-version mutation protection for later Spec-02 tickets.
- Implement real pre-checkout validation and payment workflow ownership under Spec-06.
- Move background notification, mirror, release and refund work to the outbox/Celery dispatcher in later Spec-02 tickets.
- Persist poller state or rely on redelivery/resume more explicitly when polling moves beyond process-local tracking.
