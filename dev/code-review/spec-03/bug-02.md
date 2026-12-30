# Bug-02: A valid catalog price can break checkout

Files:
- catalog/services.py#L30
- quotes/services.py#L187-L188
- payments/models.py

The rate validator permits a base price of one Star.

```python
if base_price <= 0:
    raise InvalidRate(...)
```

However, installment calculation produces the following results.

Total	Deposit	Final payment	Database accepts
1	1	0	❌
2	1	1	✅
801	401	400	✅
850	425	425	✅

The database requires both obligations to have positive amounts.

A Manager can therefore configure an apparently valid price that subsequently causes an `IntegrityError` during selection.

For Telegram updates, this can also leave the failed update pending and interfere with subsequent updates from the same customer.

## Recommended fix

Require a minimum base price of two Stars in both application validation and database constraints, assuming both installments must remain positive.

```python
if base_price < 2:
    raise InvalidRate("Base price must be at least 2 Stars")
```
