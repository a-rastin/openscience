# Bug-03: Concurrent reconciliation workers can invalidate active refund claims

Files
- outbox/worker.py — lines 628–702
- outbox/refunds.py — lines 190–270

Normal outbox processing uses claim tokens and leases to serialize external operations. The new reconciliation path bypasses that protection.

Two workers can simultaneously observe an uncertain refund and retrieve the same evidence.

record_refund_evidence() locks the row but does not verify that the work is still uncertain before applying unsuccessful evidence.

Consequently, stale evidence can overwrite a newer in_flight state and clear its claim token.

## Recommended fix

Acquire a dedicated reconciliation lease or use a conditional state transition that verifies the expected status, portion state and claim generation before applying evidence.

Add a PostgreSQL concurrency test with two reconciliation workers and a delayed Telegram response.
