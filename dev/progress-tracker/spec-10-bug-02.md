# Spec-10 / Bug-02: Abandoned revision prompts can capture unrelated messages

[Bug-02](../code-review/spec-10/bug-02.md) · [Spec-10](../specs/spec-10.md)

**Status:** fixed

## What changed

- Returning from the Revision prompt to an Order left the pending `RevisionPrompt` in place, and the dispatcher handled pending Revision, title-edit and wallet prompts before active intake drafts, so the next answer to a new Order's questionnaire could become a Revision request for the previous Order and consume a free Revision entitlement or create an unintended paid Revision. Added `access/conversation.py` with `clear_conversation_prompts`, which deletes any pending `RevisionPrompt`, `TitleEditPrompt`, `WalletRedemptionPrompt` and `WalletTopUpPrompt` for the Customer. Returning to an Order, opening menu, views or commands, starting, resuming, answering or discarding intake, beginning Revision, title-edit or wallet prompts, and successful Revision or title mutations now clear stale or competing prompts, with prompt-beginning operations wrapped in a transaction where needed. Idempotent `MutationRetry` replay remains routed independently of prompt presence, so replaying a completed submission still returns its original result after leaving the prompt. (`access/conversation.py`, `access/views.py`, `orders/intake.py`, `orders/services.py`, `payments/services.py`, `revisions/services.py`, `wallet/redemptions.py`)
- Added regressions covering returning from a Revision prompt to a new intake, switching between competing Revision, title-edit and Wallet redemption prompts, and replaying a completed Revision submission after leaving the prompt, verifying the next answer belongs only to the active workflow. (`tests/tdd/spec10-bug02-test01.py`)

## Test evidence

- `tests/tdd/spec10-bug02-test01.py` — Returning from the Revision prompt routes the next answer to the new intake; entering another workflow clears competing prompts and its answer mutates only the active target; replaying a completed Revision submission after leaving the prompt returns the original result without consuming intake.

Targeted run: spec-10 and related pytest tests passed (38 tests). Full pytest suite: 209 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing test `429f1d6`; passing fix `50a494a`; additional competing-prompt and replay regressions `f11a417`.

## Files and areas touched

- `access/conversation.py`: shared helper deleting all pending Customer prompts.
- `access/views.py`, `orders/intake.py`: clear prompts on navigation, menu/views/commands and intake start, resume, answer and discard.
- `orders/services.py`, `payments/services.py`, `revisions/services.py`, `wallet/redemptions.py`: clear competing prompts when beginning a prompt, on successful mutations and on confirmed wallet redemption.
- `tests/tdd/spec10-bug02-test01.py`: abandoned prompt, competing prompt and retry replay regression coverage.
- `changelog.md`, `dev/progress-tracker/spec-10-bug-02.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
