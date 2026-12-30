# Spec-03 / Bug-03: Price offers can be created for already quoted orders

[Bug-03](../code-review/spec-03/bug-03.md) · [Spec-03](../specs/spec-03.md)

**Status:** fixed

## What changed

- `present_price_offer()` now validates that the Order is in `intake` or `awaiting_selection` before reading rates or creating a Price Offer, raising `SelectionUnavailable` for Orders already awaiting deposit, accepted, or delivered. (`quotes/services.py`)
- The private callback handler maps `SelectionUnavailable` to the existing 409 `price_offer_unavailable` response, matching unavailable or stale Price Offers. (`access/views.py`)
- Added the bug-03 scenario covering rejected post-selection states and continued presentation for `awaiting_selection`, and indexed it in the TDD test list. (`tests/tdd/spec03-bug03-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec03-bug03-test01.py` — Orders in `awaiting_deposit`, `accepted` and `delivered` raise `SelectionUnavailable` without creating a Price Offer or changing state, while an `awaiting_selection` Order still receives a Price Offer.

Verified: targeted pytest `4 passed`; full pytest suite `57 passed`. Implementation history has failing-test and passing-implementation commits (`f8143f9`, `96218a2`).

## Files and areas touched

- `quotes/services.py`: reject ineligible Order states in `present_price_offer()` before rate lookup or offer creation.
- `access/views.py`: handle `SelectionUnavailable` as 409 `price_offer_unavailable`.
- `tests/tdd/`: bug-03 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-bug-03.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
