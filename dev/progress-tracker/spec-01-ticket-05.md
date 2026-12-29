# Spec-01 / Ticket-05: Browse Customer Order history

[Ticket-05](../tickets/spec-01/ticket-05.md) · [Spec-01](../specs/spec-01.md)

**Status:** implemented

## What changed

- Added `created_at` to `Order` with a `(customer, created_at)` index and migration `0003_order_created_at_and_more` so history queries have a stable, indexed ordering key. (`orders/models.py`, `orders/migrations/0003_order_created_at_and_more.py`)
- Routed `view:order_history` and `view:order_history:<cursor>` through the private update endpoint to an owner-scoped history view that orders newest-first by `(created_at, pk)` with a page size of ten and returns the Persian empty state with no pagination controls when the Customer has no Orders. (`access/views.py`)
- Added signed owner-bound keyset cursors carrying `customer_id`, `created_at` and `order_id`; next pages filter strictly after the last page's `(created_at, pk)` pair, and foreign, tampered or malformed cursors fail closed with the same safe `order_not_found` 404 used for unavailable Order references. (`access/views.py`)
- Added a Persian `صفحه بعدی` page control carrying the opaque signed cursor and rendered per-Order `مشاهده سفارش` buttons with `order:<reference>` callbacks from listed Orders, plus Persian `order_detail` rendering for opened Orders. (`access/views.py`, `bot/handlers.py`)
- Recorded rationale for signed owner-bound keyset cursors. (`dev/why/access.md`, `dev/why/index.md`)

Criterion 5 (Leaving the channel between pages blocks the next page; rejoining restores browsing the same history) was already satisfied by the existing membership gate applied to every Customer interaction, including history page callbacks. It is covered by a regression scenario rather than new gate logic.

## Test evidence

- `tests/tdd/spec01-ticket05-test01.test.ts` — A Customer with no Orders sees a Persian empty state without pagination controls even when another Customer has Orders.
- `tests/tdd/spec01-ticket05-test02.test.ts` — Interleaved Orders for two Customers with equal timestamps across a page break paginate until the last page without a next button, returning each owned Order exactly once and no foreign Order.
- `tests/tdd/spec01-ticket05-test03.test.ts` — Replaying another Customer's cursor returns 404 without records or counts, and malformed cursors fail safely without falling back to an unrestricted query.
- `tests/tdd/spec01-ticket05-test04.py` — aiogram opens a listed Order using an opaque owner-scoped reference, while a forwarded reference reveals nothing to another Customer.
- `tests/tdd/spec01-ticket05-test05.test.ts` — Leaving the channel between pages blocks the next page, and after rejoining the Customer can browse the same history again.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `orders/`: `Order.created_at` field, `(customer, created_at)` index, and migration `0003_order_created_at_and_more`.
- `access/`: owner-scoped Order history query, signed keyset cursor encoding/decoding, Persian empty/list responses, next-page and Order controls, and safe fail-closed cursor errors.
- `bot/`: Persian `order_detail` rendering and inline `مشاهده سفارش` Order buttons from history listings.
- `tests/tdd/`: five ticket-05 scenarios and index entries.
- `dev/why/`: Order history keyset cursor rationale record and index update.

## Follow-ups (later tickets)

- Shop, Wallet and prices still return named Persian placeholder views; connect them to their owning modules as those specs are implemented.
- Revisit the fixed page size and `(created_at, pk)` ordering when Order history needs jump-to-page navigation, a changed Order ordering, or moves beyond the single bot endpoint.
