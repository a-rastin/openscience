# Spec-07: Invitations and Referral Rewards

## Order of work

1. Issue a stable personal link and display invitation statistics.
2. Record the first eligible invitation before the first settled Deposit.
3. Credit the inviter within Final Payment settlement.

## Implementation Decisions

Give each Customer a unique opaque token for the Telegram start link. Resolve it on authenticated entry. Show the inviter their link, attributed Customer count and rewards earned without exposing research or payment details.

Serialize attribution against graph changes and the invited Customer’s first Deposit. Reject unknown tokens, self-links, cycles, replacement links and late attribution. Persist inviter, invited Customer and time. A refunded Deposit leaves the cutoff intact.

For each successful Final Payment by an invited Customer, grant the inviter 100 Stars of Wallet credit. Enforce one reward per Order linked to its settlement and grant. Include repeat Orders and fully credit-funded settlements.

## Files that change

Referrals attribution and reward records, invitation view, settlement integration and PostgreSQL race scenarios.

## Risks

Concurrent reciprocal invitations can both appear valid when checked independently.

## Proof

- Race reciprocal links and verify no cycle. Race two inviters and the first Deposit. At most one attribution precedes settlement. Refunding that Deposit never permits a new attribution.
- Fully pay two Orders for one invited Customer, one entirely from credit. Replay both settlements. Verify one invited Customer, two rewards and 200 credits.
- Verify link opening, Deposits, top-ups, paid Revisions and redelivery each add zero.

## Out of Scope

Multi-level rewards and reward withdrawals.

## Further Notes

Managers can trace the invitation and resulting grants through [Customer history and reports](spec-11.md).
