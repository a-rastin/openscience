# Bug-02: Incomplete intake can be marked completed without a Price Offer

orders/intake.py#L673-L703 · orders/intake.py#L389-L409

The implementation marks the draft completed and sets `intake_completed = True` before verifying durable completeness.

If a previously accepted document becomes unavailable before the final answer, the application can:

- Mark the draft completed.
- Tell the customer the form is complete.
- Return no Price Offer.
- Prevent further answers because the draft is no longer active.

Resuming the draft then attempts pricing again, potentially raising an unhandled `IntakeIncomplete` exception.

## Recommended fix

Validate all required evidence before committing the completed state. If validation fails, retain the active draft and return the customer to the missing or invalid question.
