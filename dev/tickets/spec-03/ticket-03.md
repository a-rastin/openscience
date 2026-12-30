# Ticket-03: Present a Price Offer for completed intake

[Spec-03 · Catalog, Price Offers and fixed Quotes](../../specs/spec-03.md)

## What to build

Present standard and Rush together in Persian for an eligible Order. Ask Orders whether intake is complete. Use prepared complete and incomplete Orders in scenarios while [Spec-04](../../specs/spec-04.md) owns form validation and consent. Keep the completion decision on the backend.

## Files that change

- Orders eligibility interface and Degree reference, Quotes module and Price Offer migration
- Private presentation action, Persian bot view and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian buttons.

- [ ] A member in private chat can request a Price Offer only for their own completed intake. An incomplete Order stays in intake even if the request claims completion. An inaccessible Order returns 404 without revealing its terms.
- [ ] Resolve the rate from the stored offering and applicable Degree. A master’s thesis proposal shows standard at 700 Stars for seven days and Rush at 850 for three days. Proposal editing shows 800 and 950 for seven and three days without a Degree.
- [ ] Both options come from one consistent read. Persist both totals and durations with the Order and an opaque Price Offer reference. After restart the reference still resolves to the exact pair shown.
- [ ] Both Persian buttons identify the presented Price Offer and their respective choices without trusting Customer-supplied prices or durations. Presentation alone creates no Quote or obligations and leaves the Order awaiting selection.
