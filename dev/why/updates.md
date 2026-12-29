# Updates

## Durable update inbox replays committed results by Telegram update ID

**Id:** 2f062fe5-1df9-4659-af80-0713eaed736e
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions and proof; ticket-01 acceptance criteria; commits 0e43d4a, 292fa80
**Revisit when:** update processing moves out of the private HTTP endpoint or Telegram stops redelivering unacknowledged updates

The private update endpoint stores each Telegram update in `UpdateInbox` keyed by unique `update_id` with its sender, Customer, payload, stored result, result status and completion time. The receipt is committed in its own transaction before processing; the business mutation and the stored result/completion commit together in a later transaction. Redelivering a completed update returns the stored result with its original status, while a failed processing transaction leaves the receipt pending so the same update ID can be retried. Expected `APIException` outcomes (validation denials, conflicts, not-found) are stored as completed results; unexpected exceptions leave the row pending and return 503 `temporary_failure` with `retry_with_same_request`.

**Reason:** storing the result lets a lost HTTP response be recovered without repeating a committed side effect such as incrementing an Order version, and committing the receipt before processing preserves a resumable record when processing fails. Keeping the receipt outside the processing transaction is what leaves the update pending after a rollback; expected HTTP errors are durable outcomes of the request rather than transient failures.

**Rejected alternative:** deduplicate only in memory, rely on the Telegram poll offset alone, or write the receipt and processing result in one transaction. In-memory deduplication and offset-only tracking lose their state on restart, and a single transaction would roll back the receipt with a failed mutation so no pending update would remain to resume.

## Per-Customer update ordering gates later updates as pending

**Id:** 0e8ba61e-fd14-42df-be79-7d84be04bc9e
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-01 acceptance criteria; commits c9f5850, d132407
**Revisit when:** Customer work moves to a queue with persisted ordering or updates can span multiple Customers

A received update is recorded before ordering is checked. Before processing any non-pre-checkout update, the backend locks the inbox row, returns 202 `pending` with `X-Telegram-Update-Status: pending` if the same Customer has an earlier incomplete update, and otherwise takes a transaction-scoped advisory lock keyed on that Customer before rechecking. Updates for different Customers proceed independently. The later same-Customer update stays stored until the earlier one completes and is then processed on redelivery.

**Reason:** a later update must not overtake an earlier unfinished update for the same Customer, even when the later update arrives concurrently or after another Customer's work finishes first. Serializing only per Customer keeps a stalled Customer from blocking everyone else, while the advisory lock closes the race between the pending check and processing.

**Rejected alternative:** process every received update immediately, or take one global lock for all Customers. Immediate processing can apply a Customer's later mutation before an earlier one, and a global lock lets one stalled Customer block every other Customer's updates.

## Pre-checkout queries bypass the per-Customer queue and run synchronously

**Id:** 477f9b20-e096-4a0f-857f-d256e5bd5365
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-01 acceptance criteria; spec-06 ownership of checkout validation; commits 721319a, 34d82fa
**Revisit when:** spec-06 implements real pre-checkout validation or the poller no longer handles updates concurrently

The backend skips the earlier-pending check and Customer advisory lock for `pre_checkout_query`, dispatches it immediately and stores `{ok: true}` as its completed result. The aiogram poller awaits `handle_pre_checkout_query` inline instead of spawning a task, while other updates are processed as background tasks; the handler answers Telegram's `answer_pre_checkout_query` from the backend response and answers `ok=false` on errors or incomplete responses.

**Reason:** Telegram requires a prompt pre-checkout answer, so waiting behind an earlier stalled update for the same Customer or behind a file transfer could let the checkout expire. Checkout validation itself is left to spec-06, so ticket-01 only routes the query synchronously and preserves a durable result.

**Rejected alternative:** queue pre-checkout behind the same Customer's earlier updates or run every update through one sequential loop. Both would block the checkout prompt behind unrelated stalled work.

## Poll offset advances only through durably completed updates

**Id:** 6d598082-097e-443c-a8a2-61c6226825a8
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions and proof; ticket-01 acceptance criteria; commits 55edf54, 721319a
**Revisit when:** poller state is persisted across restarts or Telegram polling is replaced by webhooks

The aiogram `UpdatePoller` tracks each received update as running, retry or completed and sends `offset` equal to the smallest unfinished update ID, or `highest_received + 1` once all received updates are complete. It fans non-pre-checkout updates out as tasks, retries pending or failed updates after a short delay, and never advances past an unfinished update.

**Reason:** Telegram treats an offset as acknowledging every lower update ID, so advancing past an unfinished update would stop redelivery and lose work on restart. Fanning updates out while holding the offset lets new updates for other Customers and synchronous pre-checkout proceed during a stalled transfer without acknowledging the stalled update.

**Rejected alternative:** advance the offset immediately after receipt or process updates one at a time. Advancing on receipt risks losing an interrupted update; sequential processing lets one stalled file transfer block every new update and pre-checkout.
