# Spec-03 / Ticket-03: Present a Price Offer for completed intake

[Ticket-03](../tickets/spec-03/ticket-03.md) · [Spec-03](../specs/spec-03.md)

**Status:** implemented

## What changed

- Added nullable `Order.degree` foreign key to `catalog.Degree` and `Order.intake_completed` with migrations `0007_order_degree_and_intake_completed` and `0008_alter_order_intake_completed` (database default false for existing inserts), exposed `orders.services.intake_is_complete`, and added the Persian `awaiting_selection` state label. (`orders/models.py`, `orders/services.py`, `orders/migrations/0007_order_degree_and_intake_completed.py`, `orders/migrations/0008_alter_order_intake_completed.py`)
- Added the `quotes` Django app with persisted `PriceOffer` model and migration `0001_initial`, storing a unique opaque reference plus both standard and Rush totals and durations against one Order, and registered the app. (`quotes/models.py`, `quotes/migrations/0001_initial.py`, `openscience/settings.py`)
- Added `quotes.services.present_price_offer` and `price_offer_view`: presentation locks the owned Order, rejects incomplete intake, resolves the rate from the stored offering and applicable Degree or Degree-less rate, persists both options in one row, moves `intake` Orders to `awaiting_selection`, and returns Persian terms and `انتخاب عادی` / `انتخاب فوری` buttons identified by the opaque Price Offer reference without creating a Quote or obligations. (`quotes/services.py`)
- Added private callbacks `price_offer:<order_reference>` and `view:price_offer:<price_offer_reference>` with owner-scoped lookups, 409 `intake_incomplete` and `price_offer_unavailable` responses, and 404 `order_not_found` for foreign or unknown Orders and Price Offers. (`access/views.py`)
- Added Persian bot error prompts for `intake_incomplete` and `price_offer_unavailable`. (`bot/handlers.py`)
- Added four spec-03 ticket-03 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec03-ticket03-test01.test.ts` — A member presents a Price Offer only for their own completed intake; incomplete Orders stay in intake even when the request claims completion, and foreign or unknown references return 404 without terms.
- `tests/tdd/spec03-ticket03-test02.test.ts` — Terms resolve from the stored offering and Degree: a master's thesis proposal shows 700 Stars for seven days standard and 850 for three days Rush, while proposal editing shows 800 and 950 for seven and three days without a Degree.
- `tests/tdd/spec03-ticket03-test03.test.ts` — Both options persist with an opaque Price Offer reference that still resolves to the same pair after restart, with Persian buttons and no Quote or obligations created.
- `tests/tdd/spec03-ticket03-test04.py` — The bot renders Persian Price Offer buttons identifying the presented offer and both choices.

Targeted Vitest run: 3 files / 3 tests passed. Pytest `tests/tdd/spec03-ticket03-test04.py`: 1 passed. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `orders/`: `Order.degree` and `Order.intake_completed`, migration `0007`, `intake_is_complete` and `awaiting_selection` label.
- `quotes/`: `PriceOffer` model, migration, `present_price_offer` and `price_offer_view` services with Persian terms and buttons.
- `access/views.py`: `price_offer:` and `view:price_offer:` callbacks with owner-scoped errors.
- `bot/handlers.py`: Persian error prompts for incomplete intake and unavailable Price Offers.
- `openscience/settings.py`: registered the `quotes` app.
- `tests/tdd/`: four spec-03 ticket-03 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-ticket-03.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Implement selection of a Price Offer option that locks and revalidates both options against current terms and atomically fixes a Quote with separate Deposit and Final Payment obligations.
