# Outbox

## Obligations commit transactionally and deduplicate by unique effect key

**Id:** 2f52de17-b053-4f43-b79a-c1327ce7c5db
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-05 acceptance criteria; commits 0833d0c, 39ca32e
**Revisit when:** obligations can be produced outside the database transaction that makes the triggering change, or effect keys no longer identify a single logical obligation

`commit_obligation` inserts an `OutboxWork` row with one of the four work types, a unique `effect_key`, target version, JSON payload, attempt count 0, `next_retry_at` from the injected clock, and null lease/completion in the caller's transaction. A repeated obligation with the same effect key returns the existing row without inserting another. The title-edit mutation commits a Persian notification obligation in the same transaction and returns its ID in `pending_work_ids`, which the mutation retry record stores so retries replay the same pending ID; rollback leaves neither the Order change nor the outbox row.

**Reason:** a change and its follow-up obligation must become durable together, while dispatch can fail or be retried independently after commit. Committing in one transaction means rollback removes both and leaves no orphan work, and the unique effect key makes repeated or replayed obligations idempotent even under concurrent requests.

**Rejected alternative:** enqueue directly from the request, or deduplicate obligations only with an application-level check before insert. Direct enqueue can lose committed work during a queue outage and can emit work for a rolled-back change; an unlocked pre-insert check can still insert duplicate rows under concurrency, whereas the unique effect key lets PostgreSQL arbitrate.

## Dispatchers lease due rows with row locks and queue only work IDs

**Id:** d90a276f-e1da-479f-97f9-6433d682da7d
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-05 acceptance criteria; commits fbd3fdd, 6efab7c, 870d5a3
**Revisit when:** outbox dispatch is driven by PostgreSQL notifications, workers handle work types beyond notifications, or retry/backoff scheduling is added

`dispatch_due` calls `lease_due_work`, which selects uncompleted rows with `next_retry_at <= now` and either no lease or an expired lease ordered by due time and ID using `select_for_update(skip_locked=True)`, sets `lease_expires_at` to now plus `OUTBOX_LEASE_SECONDS`, and releases the leases of rows not yet enqueued if the queue raises. `CeleryQueue.enqueue` sends only the integer work ID to `outbox.process`, so Celery/Valkey messages carry no obligation payload. `process_outbox_work` loads the row by ID, sends notification payloads through `TelegramAdapter`, and under a row lock increments `attempt_count`, sets `completed_at`, and clears the lease, returning immediately for already-completed rows. Request handling only commits the obligation and never calls Telegram.

**Reason:** row locks with skip-locked let concurrent dispatchers lease disjoint due work without blocking each other, while filtering future, completed and unexpired-lease rows keeps them out of the queue. Releasing leases for rows the queue never accepted prevents an outage from stranding work until lease expiry, and queueing only IDs keeps private document bytes and payment payloads out of Valkey and Celery. Running Telegram delivery in the worker keeps the Customer request from waiting on the external API and lets work resume from durable state.

**Rejected alternative:** select due rows without a row lock, include obligation payloads in queue messages, or send Telegram inline from the request. Unlocked selection lets two dispatchers lease the same row; payload messages expose private bytes and payment details to the queue and duplicate stored data; inline Telegram delivery makes request latency and success depend on the external send.
