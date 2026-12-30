# Ticket-05: Reserve eligible credit for installments

[Spec-05 · Wallet credit and Discount Codes](../../specs/spec-05.md)

## What to build

Give [Payments](../../specs/spec-06.md) a Wallet action that takes an attempt reference and verified installment details and returns the frozen allocations and Stars remainder. Exercise the Wallet interface with a test caller until Payments owns live attempts. Keep invoices and attempt creation in Payments.

## Files that change

- Wallet allocation records, constraints, selection and balance queries
- Wallet interface and Customer balance scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md), [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario checking the private Wallet view after a reservation through the Wallet interface against isolated PostgreSQL. Implement and verify one behavior at a time.

- [ ] For a Deposit or Final Payment, apply at most the amount due, using only the Customer’s available grants eligible for that offering. Do not apply credit to top-ups or Revision fees.
- [ ] With 80 thesis-writing-only credits and 100 unrestricted credits, reserve 120 for thesis writing. Allocate 80 and 40 respectively. Show 120 allocated and 60 available with no spend yet.
- [ ] Use the fewest permitted offerings first, counting unrestricted as shop-wide. For equal scope sizes choose the oldest grant, then ascending stable grant ID when timestamps match. Verify both ties with distinct grants.
- [ ] For a 425-Star installment with 100 eligible credits return 325 Stars due. With only thesis-writing credit for a proposal return 425 due. With sufficient eligible credit return zero due. Preserve the Quote.
- [ ] Lock competing allocations and debits so available credit never goes negative. Resume an attempt after new credit arrives and return the original split without another reservation. Reject conflicting details for the same attempt.
