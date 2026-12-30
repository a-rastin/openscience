# Bug-04: Membership loss can permanently discard delivery work

payments/services.py — Lines 933–945
outbox/worker.py — Lines 117–149

The PR correctly accepts successful payment after a customer leaves the required channel.

However, the existing worker handles missing membership by raising WorkSkipped, then records:

```python
work.status = "skipped"
work.completed_at = now
```

This makes the release work terminal.

A customer can therefore pay, leave the channel, rejoin, and still receive no automatic delivery from that queued request.

I confirmed this behavior using the worker functions with mocked membership and persistence.

## Recommended fix

Introduce a recoverable delivery state such as waiting_for_membership, with reactivation after membership verification. Preserve the original release identity to avoid duplicate delivery.

This is an integration issue with the existing worker that the new payment flow exposes.
