# Bug-03: Replay can return another customer's data

inbox.py — lines 89–110

When an update ID already exists, the implementation retrieves it solely by update ID.

```python
except IntegrityError:
    return UpdateInbox.objects.get(update_id=update_id)
```

It never verifies that the incoming sender, customer, and request content match the stored receipt.

Furthermore, _recheck_replay_access() checks the original sender's membership.

Consequently, a conflicting request from the authenticated bot interface could receive a previously stored result belonging to another customer.

This also allows changed input under an existing update ID to bypass the mutation retry-key conflict check.

## Recommended fix

Validate receipt identity before returning or processing an existing inbox row.
- Match sender ID.
- Match customer ID.
- Match canonical request content.
- Reject conflicting requests with HTTP 409.
- Preserve the original receipt unchanged.

This is a confidentiality and integrity issue, even though the endpoint requires bot authentication.
