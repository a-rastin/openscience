# Bug-01: Stale amendment can overwrite a different revision

## Locations

- revisions/services.py — L545–550
- revisions/services.py — L995–1004
- orders/services.py — L266–279

The amendment implementation selects the latest revision belonging to an order.

```python
revision = (
    Revision.objects.select_for_update()
    .filter(order=order)
    .order_by("-id")
    .first()
)
```

Although `RevisionPrompt` stores the specific revision, `submit_revision_prompt()` ignores that identity when calling `amend_revision()`.

The callback also contains only the order reference and version number.

## Failure scenario

1. A customer submits Revision A, version 1.
2. Revision A is confirmed and delivered.
3. The customer submits Revision B, version 1.
4. The customer clicks an old Telegram amendment button belonging to Revision A.
5. The customer submits replacement text.
6. Revision B is overwritten because its version also equals 1.

I reproduced this behavior with the actual amendment functions and mocked database dependencies.

Expected: Reject the stale amendment.

Actual: Revision B advances to version 2 with unintended content.

## Recommended fix

- Include the revision reference in amendment callbacks.
- Pass the revision identity through the entire amendment workflow.
- Lock and validate the exact revision.
- Include the revision identity in the idempotency input.

```python
revision = (
    Revision.objects.select_for_update()
    .filter(
        order=order,
        reference=revision_reference,
    )
    .first()
)
```

Required regression test: A stale amendment targeting a delivered revision must never modify a subsequent revision with the same version number.
