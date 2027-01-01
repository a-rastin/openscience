# Ticket-02: Collect paid Revision fees

[Spec-10 · Free and paid Revisions](../../specs/spec-10.md)

## What to build

Connect a Customer’s submitted Revision to [existing Stars checkout and settlement](../spec-06/ticket-06.md). Let the Customer resume payment from Order history and see when the request is ready for Manager confirmation.

## Files that change

- Revisions eligibility result, Payments checkout and settlement, Persian bot payment and history views
- Offering fees, settlement and replay scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario through private HTTP using a late submission and a Telegram payment adapter. For each offering exercise both a late first request and a timely additional request after a delivered free Revision.
- [ ] Verify 100 Stars for thesis proposal writing, research project proposal writing and proposal editing. Verify 350 Stars for thesis writing, thesis editing and paper writing. Show the stored fee, zero Wallet credit applied and the full XTR amount due in Persian even with sufficient credit.
- [ ] Offer no checkout for a free or settled Revision. Reject another Customer and a tampered amount. Resume the same active attempt on retry and respect a competing checkout for a different purpose.
- [ ] Keep the Revision awaiting its fee through invoice creation and pre-checkout approval. Only verified settlement makes it eligible for confirmation. Record a matching receipt even after membership lapses and require rejoining for the next Customer action. Start no deadline.
- [ ] Replay the charge with a new retry key and verify one receipt and one settlement. Route a conflicting charge to reconciliation. Leave Wallet entries, Quote installments, Referral Rewards and file release unchanged.
