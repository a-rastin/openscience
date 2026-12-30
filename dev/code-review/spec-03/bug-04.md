# Bug-04: Financial immutability is incompletely enforced

Files:
- quotes/models.py#L43-L46
- payments/models.py

The implementation protects quotes through an overridden save() method.

```python
def save(self, *args, **kwargs):
    if not self._state.adding:
        raise ValueError("Quote is immutable")
    return super().save(*args, **kwargs)
```

Django provides several write paths that bypass this method.

For example:

```python
Quote.objects.filter(pk=quote_id).update(total=500)
```

Similarly:

```python
PaymentObligation.objects.filter(
    pk=obligation_id
).update(amount=100)
```

Both operations can satisfy the existing database constraints while changing previously fixed financial terms.

The existing implementation protects ordinary instance saves. Future payment, wallet and refund modules could inadvertently bypass those protections.

## Recommended fix

- Enforce immutable financial fields at the PostgreSQL level.
- Permit updates to explicitly mutable fields such as payment status.
- Add regression tests for QuerySet.update(), bulk updates and deletion.
