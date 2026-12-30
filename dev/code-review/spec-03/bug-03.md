# Bug-03: Price offers can be created for already quoted orders

File: quotes/services.py#L54-L86

`present_price_offer()` checks intake completeness but does not enforce an eligible order state before creating a new offer.

```python
if not intake_is_complete(order):
    raise IntakeIncomplete()
```

The state check occurs after creating the offer.

```python
if order.state == "intake":
    order.state = "awaiting_selection"
```

An order with completed intake can therefore receive another price offer while it is awaiting deposit, accepted or delivered.

This creates conflicting customer-facing pricing information after a quote has already been fixed. The selection guard prevents a second quote, which limits the financial impact.

## Recommended fix

Validate eligibility before reading rates or creating an offer.

```python
if order.state not in {"intake", "awaiting_selection"}:
    raise SelectionUnavailable()
```

Map that exception to an appropriate HTTP 409 response.
