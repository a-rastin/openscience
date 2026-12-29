# Spec-02: Reliable requests and background work

## Order of work

1. Persist a received update and its processing result before advancing polling.
2. Protect mutations against replay and stale versions.
3. Recover committed work after process, broker or network failure.

## Implementation Decisions

Preserve per-Customer order. Advance the poll offset only through durably handled updates. Resume unfinished updates by unique Telegram update ID. Keep file transfers out of polling and [pre-checkout](spec-06.md).

Bind retry keys to actor, action and input. Return the committed result and pending work identifiers on identical retry. Reject changed input under the same key. Serialize competing writes in PostgreSQL, require the last seen version for edits and return the latest authorized version on conflict. Enforce independent financial uniqueness even with different keys.

Return a stable reason and permitted next action. Use HTTP 400 for invalid input, 401 for missing authentication, 403 for denial, 404 for inaccessible references, 409 for conflicts and 503 for temporary failures. Retry uncertain writes with the original key. Keep exceptions, secrets and private paths out of responses.

Commit notification, mirror, release and refund work alongside the triggering change. Store a unique effect key, target version, attempts, retry time, lease and completion time. Dispatch due IDs via Valkey to Celery. Recheck state and completion before acting. Record outcomes before completion. Reclaim expired leases after loss, respect Telegram retry delays, back off temporary failures and surface exhausted attempts. Hold ambiguous financial outcomes for reconciliation.

## Files that change

Update inbox and outbox migrations, dispatcher and worker adapters, private request handling and isolated Vitest harness.

## Risks

A worker can die after Telegram acts. A new Celery job ID provides no evidence about the previous attempt.

## Proof

- Restart with an unfinished update followed by a later update. Observe ordered completion and one effect after replay.
- Drop an HTTP response after commit. Retry with identical and changed input. Verify the original result and a conflict respectively. Exercise each error class.
- Lose Valkey after dispatch and expire the lease. Recover pending work, skip obsolete versions and leave an uncertain refund for review.

## Out of Scope

Guaranteeing a single physical Telegram message after an unknown send outcome.

## Further Notes

For all specs, write failing Vitest scenarios first through the private HTTP seam against an isolated deployment with PostgreSQL. Exercise Manager actions through Unfold. Supplement with Python tests at Django and aiogram seams. Substitute Telegram, clock and storage adapters for deterministic failures. See [system design §§9–15](../system-design.md).
