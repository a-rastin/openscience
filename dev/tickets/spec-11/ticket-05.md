# Ticket-05: Manage prices, promotions and configuration

[Spec-11 · Manager dashboard, notifications, audit and reports](../../specs/spec-11.md)

## What to build

Bring [rates](../spec-03/ticket-02.md), [Discount Codes](../spec-05/ticket-03.md) and shop configuration under the verified Manager session. Check the resulting Customer experience through the same Django interfaces used by the bot.

## Files that change

- Catalog, Wallet and Access configuration views, change interfaces and Audit
- Dashboard scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a Manager repricing one Degree after Quote selection. Exercise the dashboard over HTTPS against isolated PostgreSQL. Verify one behavior at a time.

- [ ] Change a Base Price, Rush surcharge and turnaround times. Verify both options on the next Price Offer and require reselection for a stale offer. Preserve a previously selected Quote, both installments and other Degrees.
- [ ] Issue a Discount Code with a deadline and offering restrictions. Verify the redemption rules through Wallet and preserve the scope of existing grants after promotion changes.
- [ ] Update terms and support contacts and verify the Persian bot displays them. Change Synthetic Data terms without rewriting prior consent wording or version.
- [ ] Reject invalid values and stale writes with actionable feedback. Trace each accepted edit to the signed-in Manager and correlation key. Verify a failed audit write leaves the prior settings effective.
