# Retries

## Mutation retry records are bound to actor, action and input

**Id:** 33abf6e7-1426-47b4-bbfa-2f36bca3c3e3
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; ticket-02 acceptance criteria; commits be5541c, cdd97d4, 9613d70, 67c4d9b
**Revisit when:** another mutating action needs replay protection or pending work is stored in a separate outbox

The private title-edit mutation requires a retry key from `Idempotency-Key`, `X-Retry-Key` or `retry_key` and stores a `MutationRetry` row keyed uniquely by `(customer, action, retry_key)`. The row records the input (`reference`, last seen `version` and `title`), committed `result` and `result_status`, plus `pending_work_ids`. An identical retry replays the stored result without re-running the edit, changed input under the same key returns 409 `retry_key_conflict`, and a concurrent unique-key race is resolved from the database constraint to replay or conflict. Missing or invalid keys return 400 `missing_retry_key` or `invalid_retry_key`. The Order update and retry record commit in one transaction.

**Reason:** a response can be lost after the edit commits, so a retry must return the original version 5 result instead of conflicting with the version it already advanced. Binding the key to Customer, action and input prevents another actor or action from replaying the result and prevents silently replacing a committed request with different input. Committing the record with the mutation and letting the unique constraint arbitrate races yields one change and one committed result, while a rolled-back attempt leaves no record and remains retryable.

**Rejected alternative:** rely on the version check alone, keep results in process memory, or check for an existing record only before writing. A version check alone rejects an identical retry as stale after commit; in-memory results do not survive restarts; a pre-write lookup alone lets simultaneous requests race to duplicate work.

## Stored update results recheck access before replay

**Id:** 9cea2ce1-4dc1-4888-ac6d-343b65fe4035
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** ticket-02 acceptance criteria; commits f7920b2, 52443b0
**Revisit when:** the private update response no longer contains protected Order data or membership policy moves outside Access

When a completed inbox row is replayed, the backend rechecks private-chat and channel-membership access before returning the stored result. Payment, refund and pre-checkout kinds keep their existing membership bypass. If access is denied, the response is the current denial payload rather than the stored response.

**Reason:** a stored result can contain protected Order data captured while the Customer still had access. Access policy must apply to the replay path as it does to a new request, so a Customer who left the channel cannot retrieve an earlier response by resending the update. Rechecking after completion preserves replay of the original result whenever access still holds.

**Rejected alternative:** return stored results without rechecking access, or delete stored results when membership changes. Returning them leaks protected data after access is lost; tying retention to membership would lose durable replay and require a membership-change hook.

## Bot derives one retry key per Telegram update and preserves older backends

**Id:** e79d0c4f-d5da-4a16-8407-dad3b67daa6e
**Type:** decision
**Type:** workaround
**Status:** active
**Evidence:** confirmed
**Source:** ticket-02 acceptance criteria; commits ad8ac6a, 964fcf0
**Revisit when:** all bot backend adapters accept `retry_key` directly or requests are retried for reasons other than one Telegram update

`HttpBackend` sends `Idempotency-Key` on every private request, defaulting to `telegram-update-<update_id>` when an update ID is present and a random UUID otherwise; the handler forwards the same `retry_key` only when the backend's `acknowledge` signature accepts it or accepts `**kwargs`. Retries of the same update therefore reuse the same key and body, while a new update or action gets a distinct key.

**Reason:** Telegram redelivery and poller retries replay one update, so deriving the key from the update ID makes the retry identical without requiring the poller to remember a key across restarts. Signature inspection keeps existing fake and older backend adapters working when they do not accept the new argument.

**Rejected alternative:** generate a fresh random key per HTTP attempt, or require every backend fake to accept the new parameter. A fresh key would turn each retry into a new mutation and could duplicate the edit; forcing the parameter would break existing adapters and test doubles.
