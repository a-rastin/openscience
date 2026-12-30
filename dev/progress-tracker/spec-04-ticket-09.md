# Spec-04 / Ticket-09: Present Price Offers only after valid intake

[Ticket-09](../tickets/spec-04/ticket-09.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Derived `intake_is_complete` from the completed `IntakeDraft`'s validated answers, required available private `FileReference` rows checked by owning Order and purpose, matching `Degree`, comments modes, thesis findings/data branches and a matching `SyntheticDataConsent` when findings and data are both absent; Orders without a draft retain the stored `intake_completed` flag fallback for prepared legacy scenarios. (`orders/services.py`)
- Completing intake now presents a persisted Price Offer and returns the completion message with standard and Rush totals and durations, `price_offer` and selection buttons; resuming a completed draft after cache loss returns that Price Offer and draft. (`orders/intake.py`)
- Discard accepts active or completed drafts under an Order lock and preserves the quoted Order, answers, evidence and obligations; selection rechecks intake completeness under the same Order lock so a discarded draft cannot acquire a Quote. (`orders/intake.py`, `quotes/services.py`)
- Added five Vitest scenarios and one pytest scenario for spec-04 ticket-09, updated `tests/tdd/index.md`, and aligned existing completion and database-isolation expectations with priced completion. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket09-test01.test.ts` — Completing a master's thesis proposal through the bot shows current standard and Rush totals with durations.
- `tests/tdd/spec04-ticket09-test02.test.ts` — Forged completion flags, missing required files and absent required consent never create a Price Offer or Quote.
- `tests/tdd/spec04-ticket09-test03.test.ts` — All six offerings complete through the bot with both paper sources, all comments modes, findings, data alone and affirmative consent, each showing current totals and durations.
- `tests/tdd/spec04-ticket09-test04.test.ts` — Resuming a completed form after cache loss allows Rush selection while a new form starts without altering that Order.
- `tests/tdd/spec04-ticket09-test05.test.ts` — Discarded drafts cannot acquire a Quote and selection survives a slower discard race.
- `tests/tdd/spec04-ticket09-test06.py` — Persian completed conversation shows the Price Offer and selects Rush.

Full Vitest: 120 files / 121 tests passed. Full pytest: 73 passed. Implementation history includes commits `844a47d`, `8e90b9e`, `2fd02f8`, `3faa3bc`, `4d21acf`, `ead6bd8`, `6deb3c8`, `6491a93`, `3c64b3d`, `a34eaf7`, `89eb903`, `1e5bbc8` and `09c4140`.

## Files and areas touched

- `orders/services.py`: intake completeness derivation across offerings, required file references, Degree and consent checks with draft-less flag fallback.
- `orders/intake.py`: Price Offer presentation on completion, completed-draft resume and locked discard of active or completed drafts.
- `quotes/services.py`: selection-time intake completeness recheck under the Order lock.
- `tests/tdd/`: five Vitest scenarios, one pytest scenario, index entries and aligned expectations in existing scenarios.
- `dev/changelog.md`, `dev/why/intake.md`, `dev/why/index.md`, `dev/progress-tracker/spec-04-ticket-09.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- No later ticket is required for this ticket. Retire the draft-less `intake_completed` flag fallback once prepared legacy scenarios or Orders no longer rely on it.
- Later review and Manager work consume the presented Price Offer and fixed Quote records without changing this flow.
