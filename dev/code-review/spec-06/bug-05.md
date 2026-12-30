# Bug-05: Top-up amounts lack upper-bound validation

payments/services.py — Lines 46–60

The parser accepts any positive integer.

For example, I verified that it accepts:

```python
parse_top_up_amount("99999999999999999999")
```
This exceeds the PostgreSQL integer capacity used by `PaymentAttempt.amount_due` and `external_amount`.

The result can be a database error instead of a useful Persian validation message.

## Recommended fix

Define a maximum supported top-up amount consistent with Telegram's applicable limits and the database schema. Validate the input before converting and persisting it.

Test the maximum, maximum plus one, and excessively long numeric input.
