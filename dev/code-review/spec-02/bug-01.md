# Bug-01: Refunds can be repeated after worker crashes

worker.py — lines 290–340

The worker calls Telegram before persisting evidence that the refund was attempted.

## A possible execution sequence is:

1. Worker A claims a refund.
2. Telegram successfully processes it.
3. Worker A dies before _mark_portion_completed().
4. The lease expires.
5. Worker B claims the same obligation.
6. Worker B calls Telegram again.
The existing exception handling protects against exceptions that Python catches. It cannot protect against process termination, machine failure, or a database outage immediately after the external action.


## Recommended fix

Introduce a durable per-portion in_flight status before initiating the external call.
PendingPersist in-flight statusCall TelegramConfirmed successConfirmed failureUnknown outcomeWorker crashesCompletedScheduled retryManual reconciliation

An expired claim with an unresolved in-flight financial operation must enter reconciliation.
