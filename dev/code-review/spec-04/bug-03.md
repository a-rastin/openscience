# Bug-03: Researcher names can cause a database error

orders/intake.py#L506-L510 · orders/intake.py#L669-L671 · orders/models.py#L10

The validator accepts `main_researcher` values up to 500 characters, while `Order.researcher_name` has a maximum length of 255.

I independently verified the validator's behavior.

Input length	Validator	Database capacity
255	Accepted	Valid
256	Accepted	Exceeded
500	Accepted	Exceeded
501	Rejected	Exceeded

PostgreSQL will reject the oversized value. The resulting failure can also block later Telegram updates through the inbox mechanism.

## Recommended fix

Derive the validation limit from the model field.

```python
if step == "main_researcher":
    limit = Order._meta.get_field("researcher_name").max_length
    if len(value) > limit:
        raise ValueError("researcher name is too long")
```

Add regression tests at 255 and 256 characters.
