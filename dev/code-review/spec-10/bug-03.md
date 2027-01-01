# Bug-03: Settled revisions still display a payment button

Reproduced: Yes, using isolated mocked dependencies.

Location: revisions/services.py — L281–288

```python
if revision.eligibility == "paid":
    result["buttons"].insert(
        0,
        {
            "text": "پرداخت هزینه اصلاحیه",
            "action": f"pay:revision_fee:{revision.reference}",
        },
    )
```

A paid revision retains eligibility == "paid" after settlement.

Consequently, when a customer amends an already-paid revision, the response displays both the awaiting-confirmation status and a payment button.

This directly violates Ticket 02, which requires no checkout for settled revisions.

The payment module correctly rejects repeated payment initiation, so I did not identify an actual duplicate charge through this path.

## Recommended fix

```python
if (
    revision.eligibility == "paid"
    and revision.status == "awaiting_fee"
    and revision.fee_settled_at is None
):
```

Prefer deriving both next_action and button visibility from the same condition.
