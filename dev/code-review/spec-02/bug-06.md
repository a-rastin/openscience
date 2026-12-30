# Bug-06: File release recipient ownership is not verified

worker.py — lines 89–106

The worker validates the order state, version, and channel membership.

However, it accepts telegram_id from the outbox payload without establishing that it belongs to the order's customer.

An incorrectly constructed obligation could send a private research document to another channel member.

## Recommended fix

Derive the destination from the authoritative relationship.

```python
telegram_id = order.customer.telegram_id
```

Reject mismatched payload recipients and verify that the document belongs to the same order before delivery.

Given the platform's handling of private academic documents, this deserves explicit regression coverage.
