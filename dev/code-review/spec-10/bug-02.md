# Bug-02: Abandoned revision prompts can capture unrelated messages

## Locations

- revisions/services.py — L178–189
- access/views.py — L955–956
- access/views.py — L1330–1363

The revision prompt provides a بازگشت به سفارش button. However, returning to the order does not clear the pending RevisionPrompt.

The message dispatcher processes pending revision prompts before active intake drafts.

## Failure scenario

1. A customer opens a revision request.
2. They change their mind and return to the order.
3. They begin ordering another service.
4. They submit an answer to the new order's questionnaire.
5. The backend interprets the answer as a revision request for the previous order.

This can consume the customer's single free revision entitlement or create an unintended paid revision.

Competing wallet and title-edit prompts introduce similar routing ambiguity.

## Recommended fix

Implement explicit conversation-state management.

- Cancel revision prompts when the customer exits the workflow.
- Clear mutually exclusive prompts when entering another workflow.
- Preserve idempotent replay handling independently of the current prompt.
- Consider a single authoritative active conversation state per customer.

Required regression test: Begin a revision, navigate back, start a new intake, and verify that the next answer belongs exclusively to the intake.
