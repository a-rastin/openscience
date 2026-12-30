# Ticket-04: Replace stale Price Offers before selection

[Spec-03 · Catalog, Price Offers and fixed Quotes](../../specs/spec-03.md)

## What to build

Handle stale selections through the private selection action. Lock the Order and applicable rate while comparing both presented totals and both durations with current terms. Keep this check inside the transaction that [Ticket-05](ticket-05.md) extends to fix a current Quote. Never return a separate authorization to commit later.

## Files that change

- Quotes selection and replacement logic, Catalog reads and Orders state checks
- Private selection action, Persian replacement view and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Exercise each change with each button on a fresh Order.

- [ ] Begin with a master’s thesis proposal at 700 / 850 Stars and seven / three days. In separate cases change only the standard total (Base Price 710, surcharge 140), only the Rush total (surcharge 160), only standard duration (eight days) or only Rush duration (four days).
- [ ] In all eight cases, including a change to the unselected option, show both current totals and durations in Persian with a replacement reference for the same Order. Preserve the original presented values.
- [ ] A stale click leaves the Order awaiting fresh selection with no Quote, Deposit or Final Payment. Replaying the same request with the same retry key returns the same replacement. Neither old button can select changed terms.
- [ ] Check membership, private chat and ownership on selection. Reject unknown choices and mismatched Order or Price Offer references without exposing terms or changing either Order.
