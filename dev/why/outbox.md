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
**Status:** superseded
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-06 acceptance criteria; spec-02 risk on worker death after Telegram acts; commits a15b5e4, 940f91f, 1e16d2f
**Revisit when:** already superseded for uncertain refunds by the Telegram charge reconciliation entry below; uncertain file releases remain outside automatic replay

When a Telegram call raises, the worker records `status="uncertain"` and `outcome={"state": "uncertain"}`, clears the lease and claim token, and leaves `completed_at` null. Dispatch leases only `pending` rows, so uncertain work is not automatically requeued and a later worker invocation leaves it untouched. An uncertain file release sends no document and leaves Order state and Revision fields unchanged; an uncertain refund stays out of automatic replay.

**Reason:** a transport error does not reveal whether Telegram already acted. Treating it as failure and replaying automatically can deliver a file or issue a refund twice, while marking it complete hides a possibly real effect. Preserving uncertainty keeps the effect available for explicit reconciliation instead of guessing.

**Rejected alternative:** retry automatically on any Telegram exception, mark the row failed as if no action occurred, or mark it complete so dispatch stops. Automatic retry risks duplicate file sends and duplicate refunds; assuming no action happened can repeat an external effect; marking complete loses the unresolved financial or delivery outcome.

## Retryable failures persist retry state on the effect and exhaust at an attempt limit

**Id:** a7134b73-60ec-4f8f-9d50-61bc85e948ff
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-07 acceptance criteria; commits cde36bc, 97af01c, e34b25e
**Revisit when:** retry policy moves into Celery or Valkey, or retry limits vary by work type

Non-ambiguous Telegram failures leave the work `pending`, increment the persisted `attempt_count`, store a stable `failure_reason`, clear the lease and claim token, and set `next_retry_at` to `now + retry_after` when Telegram returns a positive 429 delay or otherwise to `now + OUTBOX_RETRY_BACKOFF_SECONDS * 2^(attempt_count - 1)` capped at one hour. At `OUTBOX_MAX_ATTEMPTS`, the status becomes `exhausted` and dispatch ignores the row. Retry history stays on the row keyed by `effect_key`, so restarting the worker or receiving a new Celery job ID does not reset it.

**Reason:** temporary Telegram failures should retry without losing attempt history across restarts or job IDs. Honoring Telegram's requested delay avoids immediate rejection, exponential backoff reduces pressure during outages, and an attempt limit stops poison work while leaving it visible to Managers. Ambiguous outcomes remain outside this path because they may already have acted.

**Rejected alternative:** rely on Celery retry counts or job metadata, retry forever, or mark every Telegram failure uncertain. Celery job IDs carry no durable history across new jobs, infinite retries leave stuck work active, and marking retryable outages uncertain hides work that can safely succeed.

## Refund portions reconcile independently with evidence

**Id:** b8736de7-7c0f-424e-b294-40411182062b
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-07 acceptance criteria; commits 7874594, ae5e09b
**Revisit when:** refunds always target a single charge atomically, or Telegram exposes a status lookup for individual refunds

A refund obligation materializes one `RefundPortion` per portion key and charge ID. The worker calls Telegram only for portions whose status is not `completed`; an ambiguous timeout marks just that portion and the work `uncertain` without automatic replay, while already completed portions keep their evidence. `record_refund_evidence` closes a portion as `completed` without another Telegram call, keeps the work `uncertain` while any other portion remains uncertain, completes the work once nothing is unfinished, and reopens the work as `pending` with `refund_unsuccessful` only when evidence confirms that a portion failed.

**Reason:** a timeout after some refund calls succeeded does not prove whether the in-flight charge was refunded, and replaying the whole obligation would duplicate refunds for already completed portions. Per-portion evidence keeps completed financial effects immutable and limits any retry to the unresolved part under the same effect key.

**Rejected alternative:** treat the refund obligation as all-or-nothing, replay the full refund payload after a timeout, or reopen uncertain portions automatically. Each can refund a charge that already completed; keeping the uncertain portion open until evidence arrives avoids guessing while still allowing a confirmed failure to retry.

## Managers view outbox work and unresolved refunds through a read-only Unfold list

**Id:** 691ef043-9270-4747-835d-fd8088653fc5
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-07 acceptance criteria; commits e34b25e, 7874594
**Revisit when:** Managers can record reconciliation evidence from the admin, or role-based access beyond staff/superuser is required

`OutboxWorkAdmin` and `RefundPortionAdmin` are registered with Unfold with add, change and delete disabled. The work list shows `effect_key`, `work_type`, `status`, target reference from the payload, `target_version`, `attempt_count`, `failure_reason`, unresolved portion keys and statuses, and `next_retry_at`, with filters for work type and status and search by effect key. The failure reason is a stable reason code rather than exception text.

**Reason:** Managers need to identify exhausted effects and uncertain refunds without opening private payloads or editing financial state by hand. A read-only projection keeps invariants enforced by the worker and `record_refund_evidence` seam while safely exposing operational state.

**Rejected alternative:** expose raw payloads or exception messages in the admin, or allow hand editing of work status. Raw payloads and exception text can leak private document data, payment identifiers or secrets; direct edits bypass claim fencing and refund-portion evidence and can trigger duplicate external effects.

## Wallet refund portions restore original allocations before receipt-linked refunds

**Id:** f03024c2-c3c1-4e67-a23d-02fab029e1a0
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-08 implementation decisions; ticket-05 acceptance criteria; commits 1315b67, 126ee8b, 7078687
**Revisit when:** Wallet reversal stops recording per-allocation compensating entries, or receipt-linked external refunds can be processed alongside Wallet work

A declined Deposit's Wallet refund portions are restored through the existing per-allocation Wallet reversal before any Telegram work. Each portion posts one compensating ledger entry linked to its original grant and allocation, records that entry as its completion evidence in the same transaction, and replays without adding credit. Receipt-linked external portions stay pending without a Telegram call, and the work remains pending until every portion completes.

**Reason:** restoring each original allocation preserves its grant and offering scope while the per-allocation ledger link proves exactly which credit was returned; binding the reversal and portion evidence in one transaction keeps a failed write from leaving credit restored without completion evidence. Keeping receipt-linked portions out of the Wallet pass lets the current ticket complete Wallet-only refunds and expose the still-pending external amount separately, while a later receipt-refund worker can finish those portions without redoing the completed Wallet work.

**Rejected alternative:** credit the Customer's total refund as one customer-level adjustment, attach Telegram refund calls to every pending portion in this pass, or wait for all sources to succeed before committing any Wallet restoration. A single adjustment would lose the original allocation and grant scope, receipt-linked portions do not yet have a receipt-refund path in this ticket, and waiting for external work would prevent a fully Wallet-funded or partially Wallet-funded Deposit from recording its restored credit while Stars remain pending.

## Uncertain refunds reconcile against original Telegram charges before retry

**Id:** f416b6f4-d8cc-4603-9456-e189e5bba856
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-08 implementation decisions; ticket-06 acceptance criteria; commits e1caf98, ea090f8, f46d674

When a later worker invocation loads an `uncertain` refund whose completion time is null, it calls Telegram `getStarTransactions` before resending instead of leaving the work untouched or refunding blindly. For each uncertain or in-flight receipt portion, `classify_refund_transactions` looks only at transactions with the original Telegram charge ID: a negative entry matching the refund amount marks the portion `completed` with that transaction as confirmation evidence without another refund request; original positive-only transactions confirm `not_applied`, record `verified_not_refunded` and reopen the work so the next pass may retry; missing, unrelated or conflicting transactions leave the portion uncertain. Refund payer, charge ID and amount come from the original `PaymentReceipt`, falling back to the payload only for non-receipt charges, so the original payer is refunded even after membership loss. Confirmed transient failures record `pending_retry` on the portion and leave work pending for durable retry scheduling, and exhausted work stays pending with its failure reason and attempt count visible to Managers.

**Reason:** a timeout or crash does not reveal whether Telegram applied a refund. Resending automatically can refund twice, while treating every uncertain outcome as terminal can strand a refund Telegram never applied; querying the original charge lets the worker distinguish applied from not applied using provider evidence. Binding the target to the original receipt keeps the financial effect matched to the payer, charge and amount that created the Deposit regardless of later membership or account changes. Keeping transient failures pending with attempt visibility separates known failures eligible for retry from unknown outcomes awaiting verification, and lets Managers see exhaustion without discarding the unresolved portion.

**Rejected alternative:** automatically resend after any timeout, treat uncertainty as terminal, or complete a portion from any negative transaction matching the amount without checking the original charge ID. Blind resending can duplicate an applied refund, treating uncertainty as terminal can hide an unapplied refund indefinitely, and ignoring the charge ID would let unrelated Telegram evidence complete or reopen the wrong portion.

## Versioned notification policies keep required readiness immutable and preserve send outcomes

**Id:** a9d823e7-e822-4cc6-8804-0c433e3d55bb
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-11 implementation decisions; ticket-07 acceptance criteria; commits 83dfbaa, 5ba15ba, 18de6cd
**Revisit when:** readiness notices become optional or notification scheduling moves out of the outbox

Notification configuration lives in one versioned `NotificationPolicy` row separate from `OutboxWork` send attempts, while the optional notification switch stays on `Configuration`. Each accepted policy edit locks both rows, increments the policy version, commits a redacted `update_notification_policy` audit entry in the same transaction and schedules optional `notification:policy:<version>:<customer>` work per intended recipient at the Tehran scheduled instant. Readiness remains enabled for the Order Customer and forged attempts to disable it or change its recipient are rejected; optional sends are suppressed at commit and rechecked by worker eligibility, while required readiness notices stay queued.

**Reason:** keeping policy separate from attempts preserves prior send outcomes when Managers edit the message or recipients, and pinning scheduled work to the policy version prevents a later edit from rewriting or duplicating earlier obligations. A required readiness notice is the Customer's signal that Final Payment is available, so it must not be disableable through the same form that controls optional messages, and checking optional suppression in the worker too handles already-queued work when the setting is turned off. Committing policy, configuration, audit and scheduled work together keeps a failed audit write from leaving queued sends behind.

**Rejected alternative:** store the policy on the mutable `Configuration` row with a single per-customer notification key, or allow readiness to be disabled through the form. A single mutable key and shared row would let policy edits overwrite schedule intent or lose prior attempt context, and disabling readiness would leave Customers unable to know Final Payment is available. Whether a separate policy history table was considered is unknown.

## Notification attempts are retained separately and manual retry reopens the original effect

**Id:** 8f621df0-bfe6-49b2-9a2c-390f6c06e7df
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-11 implementation decisions; ticket-08 acceptance criteria; commits d0461ea, f21e266, 7bd7601
**Revisit when:** notification retries may target a different effect key or attempt history moves onto the work row's outcome

Each notification attempt is stored as a separate append-only `NotificationAttempt` row with recipient, attempt time, outcome, safe failure reason and next retry time, while manual recovery reopens the existing `OutboxWork` under its original `effect_key` rather than creating a new obligation. Retry locks the work, requires a correlation key, rejects completed, non-failed and active-lease work, clears only retry state while retaining earlier attempts, and commits a redacted `retry_notification` `ManagerAction` in the same transaction without changing policy, Orders, installments or delivery evidence.

**Reason:** retaining failures beside later recoveries preserves the full outcome history required for inspection, and reusing the original effect key keeps duplicate-effect suppression intact so concurrent retries and post-completion replays cannot cause a second send. Rejecting active-lease work and completed notices prevents a Manager action from racing a worker or reopening an effect that already happened, while transactional redacted audit records who recovered the notice without exposing message contents or mutating unrelated financial and delivery state.

**Rejected alternative:** create a new outbox row for a retry, overwrite the work row's outcome so only the latest state remains, or allow retrying completed or leased work. A new row or new effect key loses uniqueness of the original obligation and can send twice; overwriting outcomes loses the failure history Managers need; retrying completed or in-flight work can duplicate an already-recorded external effect.

## Refund completion requires completed portions to total the Deposit

**Id:** 957c1796-931c-4681-b234-5d432e1c09f1
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-08 implementation decisions; ticket-06 acceptance criteria; commits f5e813d, a67dca0

A refund work completes only when every portion is `completed` and their amounts sum to both the declared Deposit total in the work payload and the linked Deposit obligation amount. When completed portions do not total the Deposit, the work stays pending with `refund_total_mismatch` instead of completing and marking the obligation `refunded`; `mark_refunded_obligation` enforces the same totals under row lock.

**Reason:** spec-08 marks a Deposit refunded only when completed portions equal the Deposit. A completed portion set whose total is short or over indicates a missing or mismatched source portion rather than a settled refund, so completing the work or changing the obligation then would report a full refund that did not happen. Checking both the declared total and the obligation amount catches a missing portion even when the portion rows themselves sum consistently.

**Rejected alternative:** mark refunded whenever all existing portions are complete, or trust the obligation amount alone without the declared Deposit total. All-complete ignores a missing or truncated portion set, and dropping the declared-total check lets a later source change make the recorded portions silently disagree with the Deposit amount being refunded.
