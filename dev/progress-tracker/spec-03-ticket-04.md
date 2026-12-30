# Spec-03 / Ticket-04: Replace stale Price Offers before selection

[Ticket-04](../tickets/spec-03/ticket-04.md) · [Spec-03](../specs/spec-03.md)

**Status:** implemented

## What changed

- Added `quotes.services.select_price_offer`: selection locks the owned Order and applicable Rate, compares both stored totals and durations with current terms, and when any value differs — including a change to the unselected option — persists a replacement Price Offer for the same Order and returns Persian terms and fresh `select:<reference>:standard|rush` buttons while leaving the original presented offer intact. (`quotes/services.py`)
- Kept stale selection inside the selection transaction without returning a separate authorization: the Order stays `awaiting_selection` with no Quote, Deposit, Final Payment or outbox work, and neither old button can select changed terms. (`quotes/services.py`)
- Added retry-key support for stale selection replacements through `MutationRetry` with action `select_price_offer`, so an identical retry replays the same replacement result and changed input returns 409 `retry_key_conflict`. (`quotes/services.py`, `access/views.py`)
- Added the private `select:<price_offer_reference>:<choice>` callback with owner-scoped lookups, 400 `invalid_selection` for unknown choices or malformed actions, 404 `order_not_found` for foreign/unknown offers and mismatched Order or Price Offer references, and `price_offer_unavailable` for non-selectable states or missing rates. (`access/views.py`)
- Added a Persian bot prompt for `invalid_selection`. (`bot/handlers.py`)
- Added three spec-03 ticket-04 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec03-ticket04-test01.test.ts` — Each of four current-term changes (standard total, Rush total, standard duration, Rush duration) is exercised with each button on a fresh Order; all eight stale selections return Persian current totals and durations with a new replacement reference for the same Order while preserving the original stored offer.
- `tests/tdd/spec03-ticket04-test02.test.ts` — A stale click leaves the Order awaiting selection with no Quote, Deposit, Final Payment or outbox work; replaying the same request and retry key returns the same replacement without another offer row, and using the old button again cannot select changed terms.
- `tests/tdd/spec03-ticket04-test03.test.ts` — Selection enforces membership, private chat and ownership; foreign and unknown offers and mismatched Order or Price Offer references return indistinguishable 404 responses without exposing terms, and unknown choices return 400 while both Orders and Price Offers stay unchanged.

Targeted Vitest run: 6 files passed including ticket-03 scenarios. Pytest `tests/tdd/spec03-ticket03-test04.py`: 1 passed. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `quotes/services.py`: `select_price_offer`, current-term comparison, replacement offer persistence and retry-key replay.
- `access/views.py`: `select:` callback dispatch, `InvalidSelection` response and retry-key conflict mapping.
- `bot/handlers.py`: Persian `invalid_selection` prompt.
- `tests/tdd/`: three spec-03 ticket-04 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-ticket-04.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Ticket-05 extends the locked selection transaction to fix a current Quote with immutable option, duration and total plus separate Deposit and Final Payment obligations.
