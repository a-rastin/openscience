# Ticket-05: Browse Customer Order history

[Spec-01 · Persian bot access and Order history](../../specs/spec-01.md)

## What to build

Open «سفارش‌های من» from `/subscriptions` or the menu. Show the Customer’s Orders in a stable order with opaque navigation controls. Use persisted example Orders to verify browsing independently of intake.

## Files that change

- Customer and time index, Orders history query, private DRF view, Persian history controls
- Vitest scenarios under `tests/tdd/` and Python tests at the aiogram seam

## Blocked by

Blocked by: [Ticket-03](ticket-03.md), [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Follow the [shared request and test rules](../../specs/spec-02.md). Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for Telegram behavior.

- [ ] A Customer with no Orders sees a Persian empty state with no pagination controls, even when another Customer has Orders.
- [ ] With interleaved Orders for two Customers and equal timestamps across a page break, traversing all pages returns each owned Order exactly once and no foreign Order. The last page has no next button.
- [ ] Replaying another Customer’s cursor through authenticated DRF returns 404 without records or counts. A malformed cursor fails safely without falling back to an unrestricted query.
- [ ] An aiogram test opens a listed Order using an opaque owner-scoped reference. A forwarded reference reveals nothing to another Customer.
- [ ] Leaving the channel between pages blocks the next page. After rejoining, the Customer can browse the same history again.
