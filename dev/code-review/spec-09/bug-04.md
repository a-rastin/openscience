# Bug-04: Manager retry can duplicate an active document mirror

Location: orders/documents.py, lines 209–270

The retry operation accepts pending work and clears its active lease.

```python
if work.status not in {"exhausted", "pending"}:
    raise MirrorRetryConflict("mirror_not_retryable")

...

work.lease_expires_at = None
work.claim_token = None
```

A worker actively uploading a document also has pending status.

A manager can therefore invalidate the worker's claim while Telegram is processing the upload. A second worker can claim the same work and upload another copy.

The first successful upload may lose its message reference because its claim token is no longer valid.

## Required fix

- Reject retries while a valid lease exists.
- Restrict manager retries to genuinely failed or exhausted work.
- Preserve evidence of successful external requests from workers that lose their claim.

This requires a concurrency regression test.
