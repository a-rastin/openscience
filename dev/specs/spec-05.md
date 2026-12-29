# Spec-05: Wallet credit and Discount Codes

## Order of work

1. Record grants, allocations and signed ledger entries in whole Stars.
2. Expose the balance, Manager adjustments and Discount Code redemption.
3. Reserve eligible credit for installments and support release, spending and reversal.

## Implementation Decisions

Wallet credit is non-withdrawable and usable only at Open Science. Show available and allocated amounts separately. Link grants to their source, owner and offering scope. Require a reason and an audit entry for Manager adjustments. Under lock prevent negative available credit and preserve outstanding allocations.

Let Managers issue fixed-credit Discount Codes for all or selected offerings with an optional redemption deadline. Use one redemption action from intake and Wallet. Check validity and enforce one redemption globally in PostgreSQL. Commit redemption and grant together. Snapshot scope on the grant. Later code edits or expiry leave redeemed credit intact.

For either installment automatically allocate up to the amount due. Use eligible grants with the fewest permitted offerings first, counting unrestricted grants as shop-wide. Break ties by oldest grant then stable grant ID. Freeze the allocation by attempt. Release unspent reservations on valid cancellation or expiry. Spend on settlement and reverse with compensating entries linked to original grants.

## Files that change

Wallet ledger, grant and redemption migrations, Manager promotion and adjustment views, bot balance and redemption flows, concurrency scenarios.

## Risks

Spending unrestricted credit first can strand restricted credit. Reversing into a new unrestricted grant can bypass the original terms.

## Proof

- Race two Customers redeeming the same code through different views. Exactly one receives one grant. An expired unredeemed code grants nothing.
- With 80 thesis-only credits and 100 unrestricted credits, reserve 120 for a thesis. Observe allocations of 80 and 40. A competing debit of 61 fails. Cancel and verify 180 available.
- Verify tie ordering with equal scopes and timestamps. After the deadline restore a spent thesis-only grant and verify it still cannot fund a proposal or change a Quote.

## Out of Scope

Withdrawals, transfers and direct changes to historical entries.

## Further Notes

[Payments](spec-06.md) owns attempts and top-ups. [Referrals](spec-07.md) issues rewards through the same ledger.
