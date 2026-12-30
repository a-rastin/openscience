# Bug-01: Pre-checkout can approve an invalid backend response

bot/handlers.py — Lines 499–505

The handler defaults to approval.

```python
ok = True
if isinstance(acknowledgement, dict):
    if "ok" in acknowledgement:
        ok = bool(acknowledgement["ok"])
    elif _is_incomplete(acknowledgement) or "reason" in acknowledgement:
        ok = False
```

The existing HTTP backend can return an HTTP error as a dictionary containing detail without reason.

Backend response	Current decision	Expected
"{""ok"": true}"	Approve	Approve
"{""ok"": false}"	Reject	Reject
"{""detail"": ""Unauthorized""}"	Approve	Reject
{}	Approve	Reject
"{""ok"": ""false""}"	Approve	Reject

I reproduced the unauthorized-response case using the actual handler with a mocked backend.

Although this permissive default predates the PR, introducing real checkout makes it financially consequential.

## Recommended fix

```python
ok = (
    isinstance(acknowledgement, dict)
    and not _is_incomplete(acknowledgement)
    and acknowledgement.get("ok") is True
)
```

Also reject unsuccessful HTTP responses explicitly in the backend adapter.
