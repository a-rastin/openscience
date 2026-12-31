# Bug-03: Unconfirmed staff-channel copies can be reported as deleted

Location: orders/retention.py, lines 45–93

```python
if mirror is not None and mirror.message_id is None:
    return "deleted before copy"
```

A missing Telegram message ID does not establish that a document was never uploaded.

For example, Telegram may accept the document while the response times out. The worker records an uncertain outcome, but deletion subsequently overwrites that work status with skipped.

The retention dashboard can then report successful cleanup while a private document remains in the staff channel.

## Impact

- Misleading deletion confirmation.
- Potential retention of sensitive research documents.
- Loss of evidence needed for manual cleanup.

## Required fix

Preserve uncertain mirror outcomes independently of work cancellation. Represent unresolved channel copies explicitly and prevent cleanup from being marked complete until reconciliation occurs.
