Bug-04: Workers bypass persisted retry deadlines

worker.py — lines 24–42

The dispatcher correctly checks next_retry_at. The worker's claim_work() does not.

A delayed or duplicate Celery message can therefore execute work before Telegram's required retry delay expires.

Add the eligibility check inside the locked claim transaction.

```python
if work.next_retry_at > now:
    return None, work
```

The dispatcher and worker must independently enforce retry eligibility.
