# Spec-03 / Ticket-05: Fix the Quote and create both payment obligations atomically

[Ticket-05](../tickets/spec-03/ticket-05.md) · [Spec-03](../specs/spec-03.md)

**Status:** implemented

## What changed

- Added the `Quote` model and migration `0002_quote`: one immutable Quote per Order with `option`, `total` and `duration` plus valid-option and positive-value check constraints. (`quotes/models.py`, `quotes/migrations/0002_quote.py`)
- Added the `PaymentObligation` model and migrations `0003_paymentobligation` and `0004_paymentobligation_quote_and_more` with `deposit` and `final_payment` kinds, default `unpaid` status, positive-amount checks, immutability guards for quote/kind/amount, and a unique constraint per Quote and kind. (`payments/models.py`, `payments/migrations/`)
- Extended the locked `quotes.services.select_price_offer` transaction: a current selection fixes the Quote, creates separate unpaid Deposit and Final Payment obligations (Deposit rounded half up, remainder as Final Payment), moves the Order to `awaiting_deposit`, and returns a Persian confirmation matching the persisted terms; stale offers still replace before any financial record, retries replay the stored result, and racing buttons or Manager edits yield either a fresh Price Offer or one consistent Quote and obligation pair. (`quotes/services.py`)
- Added nine spec-03 ticket-05 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec03-ticket05-test01.test.ts` — Rush selection fixes a 850-Star, three-day Quote with two 425-Star unpaid obligations, awaits Deposit, and starts no checkout or delivery clock.
- `tests/tdd/spec03-ticket05-test02.test.ts` — Standard selection from a replacement 801-Star Price Offer preserves duration and splits 401-Star Deposit and 400-Star Final Payment while unrelated rate edits leave unchanged terms usable.
- `tests/tdd/spec03-ticket05-test03.test.ts` — Repricing and restart keep the selected Quote and obligations unchanged while the Order reopens as awaiting Deposit and the original selection is unavailable.
- `tests/tdd/spec03-ticket05-test04.py` — Forcing the second obligation write to fail rolls back Quote, obligations and retry record, leaving the Order selectable; the subsequent retry commits all records.
- `tests/tdd/spec03-ticket05-test05.test.ts` — Identical retry replays the original Quote; the same key for the other choice returns `retry_key_conflict`, and a distinct key cannot create a second Quote.
- `tests/tdd/spec03-ticket05-test06.py` — Database constraints enforce one Quote per Order, one obligation of each kind per Quote, and protect Quotes from Order deletion.
- `tests/tdd/spec03-ticket05-test07.py` — Quote terms and obligation amounts cannot be rewritten through model saves.
- `tests/tdd/spec03-ticket05-test08.test.ts` — Racing standard and Rush buttons commit exactly one displayed option and its matching obligation pair.
- `tests/tdd/spec03-ticket05-test09.test.ts` — Racing selection against a Manager edit either requires a fresh choice with no Quote or commits the displayed option and matching obligations with no mixed old/new terms.

Targeted Vitest run: 6 files / 6 tests passed. Pytest targeted run for ticket-05: 3 passed. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `quotes/models.py`, `quotes/migrations/0002_quote.py`: immutable `Quote` model and constraints.
- `payments/models.py`, `payments/migrations/0003_paymentobligation.py`, `payments/migrations/0004_paymentobligation_quote_and_more.py`: `PaymentObligation` model, constraints and immutability.
- `quotes/services.py`: atomic Quote and obligation creation, half-up split, `awaiting_deposit` transition, Persian result and retry/race handling.
- `tests/tdd/`: nine spec-03 ticket-05 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-ticket-05.md`, `dev/why/quotes.md`, `dev/why/index.md`: changelog, ticket progress record and rationale.

## Follow-ups (later tickets)

- Spec-06 consumes the fixed Deposit and Final Payment obligations for collection; Spec-08 starts the delivery clock at Manager Acceptance. Wallet credits must not rewrite fixed obligation amounts.
