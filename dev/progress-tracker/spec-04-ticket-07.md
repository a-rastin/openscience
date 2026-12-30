# Spec-04 / Ticket-07: Capture explicit Synthetic Data consent

[Ticket-07](../tickets/spec-04/ticket-07.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Added versioned Synthetic Data terms to the single-row `Configuration` with a default Persian wording, terms version, and Unfold Manager editor that rejects blank terms, forbids add/delete, and increments the version only when the wording changes. (`access/models.py`, `access/admin.py`, `access/migrations/0006_configuration_synthetic_data_terms_and_more.py`)
- Added `SyntheticDataConsent` with migration `0012_syntheticdataconsent` storing the displayed wording, terms version, owning Customer and Order, and UTC acceptance time one-to-one per Order, plus a read-only Unfold Manager view. (`orders/models.py`, `orders/admin.py`, `orders/migrations/0012_syntheticdataconsent.py`)
- Displayed the current Persian terms only on the `consent` question after two explicit negative evidence answers, included `terms_version` in the question and affirmative button action, and made stale consent errors re-render the current terms. (`orders/intake.py`, `bot/handlers.py`)
- Accepted only affirmative responses from the owning Customer at the active draft version, `consent` step, and displayed terms version; acceptance records one consent, stores the `consent` answer, completes intake, and sets `Order.intake_completed`, while refusal, stale terms, stale draft or step, foreign responses, replay with a different key, and restarts leave pricing blocked without duplicate evidence. (`orders/intake.py`)
- Added four spec-04 ticket-07 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket07-test01.test.ts` — Synthetic Data terms render only after two negative evidence answers; refusal and restart leave the draft at `consent` with `intake_completed` false and Price Offer requests returning 409 `intake_incomplete`.
- `tests/tdd/spec04-ticket07-test02.test.ts` — Owning Customer consent records the exact displayed wording, version, Customer, Order and UTC acceptance time once; foreign, stale-draft, wrong-step, stale-terms and non-affirmative responses are rejected, and same-key replay returns the same result without duplicate evidence.
- `tests/tdd/spec04-ticket07-test03.test.ts` — A Manager changes current terms in the dashboard, increments the version, and the accepted consent retains its original wording, version, identities and time in the read-only Manager view.
- `tests/tdd/spec04-ticket07-test04.py` — Persian aiogram consent conversation renders the configured terms and `بله`/`انصراف از فرم` buttons within Telegram's 64-byte limit, rejects a stale terms version with the new terms, and records affirmative consent with the current version.

Targeted Vitest run: `3 files / 3 tests passed`. Pytest targeted run for ticket-07: `1 passed`. Implementation history includes commits `6ce656d` (versioned terms and consent model), `b2a5662` (affirmative consent evidence), `156c07d` (Manager terms editor and read-only consent view) and `7fb1454` (current terms on stale consent errors), with scenario coverage in `0b72f96`, `521b573`, `e644d05`, `2909de2` and `afd76fd`.

## Files and areas touched

- `access/models.py`, `access/admin.py`, `access/migrations/0006_configuration_synthetic_data_terms_and_more.py`: versioned Synthetic Data terms configuration and Manager editor.
- `orders/models.py`, `orders/admin.py`, `orders/migrations/0012_syntheticdataconsent.py`: consent evidence model and read-only Manager view.
- `orders/intake.py`, `bot/handlers.py`: versioned consent question, validation, consent recording, and Persian rendering.
- `tests/tdd/`: three spec-04 ticket-07 Vitest scenarios, one pytest scenario and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-04-ticket-07.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-08 adds optional instructions and Discount Code redemption after valid thesis writing consent.
- Later review work uses the stored consent evidence for Manager review and manual labeling.
- Later storage work replaces prepared private file references with durable upload handling; Price Offers are presented only after valid intake.
