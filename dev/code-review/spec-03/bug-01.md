# Bug-01: Incorrect deposit status before payment

File: orders/services.py#L72

```python
deposit_settled = order.state not in {"intake", "awaiting_deposit"}
```

The PR introduces `awaiting_selection` without updating this condition.

Consequently, customers who have received a price offer but have yet to select an option see their deposit marked as paid.

I reproduced the following output using the existing order-detail function with a simulated order.

```
وضعیت: در انتظار انتخاب
پیش‌پرداخت: تسویه‌شده
تسویه‌حساب: پرداخت‌نشده
```

## Recommended fix

```python
deposit_settled = order.state not in {
    "intake",
    "awaiting_selection",
    "awaiting_deposit",
}
```

Longer term, derive payment status directly from payment obligations.
