# Bug-03: File release can select an unrelated document

payments/services.py — Lines 885–893

```python
preferred = files.filter(
    purpose__in=["archive", "delivery", "delivery_archive"]
).first()

document = preferred or files.first()
```

When an archive is unavailable, this selects the newest available file belonging to the order.

That file could be a customer-uploaded source document, comments, or another intake attachment.

The existing outbox worker checks whether the document belongs to the order but does not enforce its delivery purpose.

I reproduced the fallback selecting a customer comments document.

## Recommended fix

- Remove the arbitrary file fallback.
- Bind final payment to an explicit delivery archive and version.
- Prevent checkout initiation when the required release target is missing.
- Preserve a successfully received payment and surface a recoverable delivery problem if the archive becomes unavailable afterward.
This should be corrected before connecting the implementation to the live delivery workflow in Spec-09.
