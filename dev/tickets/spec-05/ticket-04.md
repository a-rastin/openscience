# Ticket-04: Redeem Discount Codes through Wallet and intake

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Provide the production adapter for the [existing intake redemption seam](../../../wallet/redemption.py) and use it from the Persian Wallet. Preserve the [optional intake flow](../spec-04/ticket-08.md). Commit redemption, grant and ledger credit together.

## Files that change

- Wallet redemption migration, production adapter and configuration
- Private bot interface, Persian Wallet and intake flows, race scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md), [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario racing intake and Wallet redemption through private HTTP against isolated PostgreSQL. Implement and verify one behavior at a time.

- [ ] Race two eligible Customers using the same 80-Star code through different views. PostgreSQL enforces one redemption per code globally. Exactly one Customer receives one grant and 80 credits.
- [ ] Reject unknown, already redeemed and expired unredeemed codes without credit. Check membership and verified identity on both paths. Allow correction or skip during intake without losing earlier answers.
- [ ] A failure while recording credit leaves the code redeemable. Retry an uncertain result with the same key and return the committed result once confirmed. Reject changed input under that key. A fresh key cannot redeem the code again.
- [ ] Snapshot the amount and permitted offerings on the winning Customer’s grant. Later edits or deadline passage neither change the grant nor reopen redemption.
- [ ] Show confirmed credit in Persian and refresh the Wallet balance. Redemption leaves the Price Offer, Quote and installment amounts unchanged.
