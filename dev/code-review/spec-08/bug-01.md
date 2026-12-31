# Bug-01: Uncertain refunds can remain unresolved indefinitely

Files
- outbox/worker.py — lines 704–719
- outbox/dispatch.py — lines 11–30

The new reconciliation logic executes when process_outbox_work() receives an uncertain refund.

However, the dispatcher only selects work satisfying this condition.

```python

.filter(
    status="pending",
    completed_at__isnull=True,
    next_retry_at__lte=now,
)
```

An uncertain refund is therefore excluded from normal dispatch.

## Failure scenario

1. A Manager declines an Order with a 425-Star Deposit.
2. The worker restores 100 Wallet credits.
3. Telegram applies the remaining 325-Star refund.
4. The HTTP response times out.
5. The refund becomes uncertain.
6. Subsequent dispatch cycles ignore it.
The customer may continue seeing a pending refund even though Telegram has returned the money.

The new integration test explicitly invokes the worker again, bypassing this scheduling gap.

## Recommended fix

Introduce durable scheduling for uncertain refund verification, with independent backoff and leasing. Keep verification separate from sending another refund request.

Add an integration test where recovery occurs through the production dispatcher without manually invoking the worker by ID.
