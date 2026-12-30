# Bug-04: Real Telegram uploads cannot complete the intake

bot/handlers.py#L332-L360 · orders/intake.py#L449-L461

The bot forwards Telegram's `file_id` as a `file_reference`. The backend requires an existing FileReference record matching the Order, purpose, and availability.

The implementation does not create that record when a customer uploads a document. Tests prepare these records beforehand.

This affects four offerings:

- Proposal editing
- Thesis writing
- Thesis editing
- Paper writing

The progress documentation explicitly defers durable upload handling to Spec-09. That is a reasonable development dependency, but the current PR cannot deliver the claimed end-to-end functionality independently.

## Recommended fix

Integrate the private document registration interface before enabling these offerings in production. Add an integration test that starts with a Telegram document and no pre-existing `FileReference`.
