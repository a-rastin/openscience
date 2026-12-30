# Bug-02: Case-insensitive discount-code uniqueness is vulnerable to concurrency

wallet/models.py — lines 7–26
wallet/promotions.py — lines 124–143

The application checks uniqueness case-insensitively.

```python
DiscountCode.objects.filter(code__iexact=code).exists()
```

The database uses a conventional unique constraint.

```python
code = models.CharField(max_length=64, unique=True)
```

Under standard PostgreSQL text comparison, these enforce different rules.

Two concurrent Managers could create `SAVE80` and `save80`. Both application checks can pass before either transaction commits.

Redemption subsequently uses `code__iexact` and `.first()`, potentially making one promotion inaccessible or applying unintended terms.

## Required fix

Enforce the same uniqueness rule in PostgreSQL.

```python
from django.db.models.functions import Lower

models.UniqueConstraint(
    Lower("code"),
    name="wallet_discount_code_unique_lower",
)
```

Alternatively, normalize codes consistently before storage and lookup.

Add a concurrency test that issues differently capitalized versions of the same code.
