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
**Revisit when:** outbox dispatch is driven by PostgreSQL notifications, or retry/backoff scheduling is added

`dispatch_due` calls `lease_due_work`, which selects pending uncompleted rows with `next_retry_at <= now` and either no lease or an expired lease ordered by due time and ID using `select_for_update(skip_locked=True)`, sets `lease_expires_at` to now plus `OUTBOX_LEASE_SECONDS`, clears any old `claim_token`, and releases the leases of rows not yet enqueued if the queue raises. `CeleryQueue.enqueue` sends only the integer work ID to `outbox.process`, so Celery/Valkey messages carry no obligation payload. `process_outbox_work` loads the row by ID and delivers it worker-side through `TelegramAdapter`; later ticket-06 work added claim fencing, eligibility rechecks and durable outcome recording (see below). Request handling only commits the obligation and never calls Telegram.

**Reason:** row locks with skip-locked let concurrent dispatchers lease disjoint due work without blocking each other, while filtering future, completed and unexpired-lease rows keeps them out of the queue. Releasing leases for rows the queue never accepted prevents an outage from stranding work until lease expiry, and queueing only IDs keeps private document bytes and payment payloads out of Valkey and Celery. Running Telegram delivery in the worker keeps the Customer request from waiting on the external API and lets work resume from durable state.

**Rejected alternative:** select due rows without a row lock, include obligation payloads in queue messages, or send Telegram inline from the request. Unlocked selection lets two dispatchers lease the same row; payload messages expose private bytes and payment details to the queue and duplicate stored data; inline Telegram delivery makes request latency and success depend on the external send.

## Worker claims fence execution and outcomes are durable before completion

**Id:** ceaaaee6-761b-4057-953e-2cc0c38637e1
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-06 acceptance criteria; commits 1a20b93, 88de32c, 91abfe6
**Revisit when:** worker execution moves to a transport with exactly-once delivery, or reconciliation for `uncertain` work is introduced

`process_outbox_work` claims a pending row in a row-locked transaction by writing a random `claim_token` and extending `lease_expires_at` by `OUTBOX_LEASE_SECONDS`. A live claim rejects competing deliveries, while an expired lease allows a new worker to replace the token. The worker records `outcome` through a token-fenced update before `complete_work` marks the row `completed` with `attempt_count`, `completed_at` and a cleared lease. A worker interrupted after recording an outcome but before completion resumes from that saved outcome without calling Telegram again.

**Reason:** a Celery job ID or a lease expiry timestamp alone cannot identify which attempt still owns the work. Fencing every outcome write against the claim token stops a slow or expired worker from overwriting a newer result, and writing the outcome before completion leaves durable evidence to finish recovery without repeating an external effect.

**Rejected alternative:** trust the Celery delivery ID, check only `completed_at`, or mark completion before storing the outcome. A new Celery job carries no evidence of the prior attempt's result; checking only `completed_at` lets an expired worker overwrite a newer outcome or complete a row without evidence; completing first loses the evidence needed to recover without another external call.

## Workers recheck Order version and release eligibility before external action

**Id:** 8f2e28e5-c372-464c-920e-ff05a5dcf92f
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-06 acceptance criteria; commits 067a5b6, 1e16d2f
**Revisit when:** obligations reference entities other than Orders, or release eligibility rules move to a shared policy module

Before acting, the worker reads the referenced Order and skips work whose target is missing or whose Order version differs from `target_version`; `file_release` additionally requires a release-eligible Order state (`paid_awaiting_delivery` or `delivered`) and a successful current channel-membership check. Skipped work records `status="skipped"` with a safe reason, sets `completed_at`, clears the lease and claim token, and sends nothing. Completed work is not claimed again under any later job ID.

**Reason:** a committed obligation captures intent at commit time, but the Order can move to a new version or the Customer can lose membership before a worker runs. Rechecking current state prevents releasing a file for an obsolete or unauthorized target even when the queued message is replayed or delayed.

**Rejected alternative:** trust the target version and payload snapshotted at commit, or check only whether the row is completed. The snapshot becomes stale between commit and execution, and a completed-only check still sends files for revoked or superseded obligations.

## Ambiguous external outcomes are recorded as uncertain and excluded from automatic replay

**Id:** b9c4bb2f-d219-4d8e-a558-7a19a86c445c
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-06 acceptance criteria; spec-02 risk on worker death after Telegram acts; commits a15b5e4, 940f91f, 1e16d2f
**Revisit when:** controlled resend or reconciliation workflows for uncertain releases and refunds are added, or Telegram provides idempotent delivery guarantees

When a Telegram call raises, the worker records `status="uncertain"` and `outcome={"state": "uncertain"}`, clears the lease and claim token, and leaves `completed_at` null. Dispatch leases only `pending` rows, so uncertain work is not automatically requeued and a later worker invocation leaves it untouched. An uncertain file release sends no document and leaves Order state and Revision fields unchanged; an uncertain refund stays out of automatic replay.

**Reason:** a transport error does not reveal whether Telegram already acted. Treating it as failure and replaying automatically can deliver a file or issue a refund twice, while marking it complete hides a possibly real effect. Preserving uncertainty keeps the effect available for explicit reconciliation instead of guessing.

**Rejected alternative:** retry automatically on any Telegram exception, mark the row failed as if no action occurred, or mark it complete so dispatch stops. Automatic retry risks duplicate file sends and duplicate refunds; assuming no action happened can repeat an external effect; marking complete loses the unresolved financial or delivery outcome.
