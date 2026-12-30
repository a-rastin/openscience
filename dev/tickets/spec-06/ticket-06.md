# Ticket-06: Collect a payable Revision fee

[Spec-06 · Telegram Stars checkout and settlement](../../specs/spec-06.md)

## What to build

Collect Telegram Stars for an authoritative payable Revision fee and expose settled status for Manager confirmation. Exercise the Payments interface with a payable Revision fixture at the same seam [Spec-10](../../specs/spec-10.md) will use for live fee eligibility and confirmation. Derive the amount and owner from the payable record.

## Files that change

- Revision fee purpose, checkout and settlement result, Persian payment view
- Revision fee, approval and settlement scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario starting checkout against a payable Revision fee through private HTTP against isolated PostgreSQL.

- [ ] For fixtures with payable fees of 100 and 350 Stars, show the stored amount, zero applied Wallet credit and the full amount due. Issue an invoice in XTR for the fee even when the Customer has sufficient Wallet credit.
- [ ] Reject a free Revision, an already-settled fee, an inaccessible Revision and a caller-supplied amount that differs from the stored fee. A competing payment purpose uses the same one-active-attempt guard.
- [ ] After pre-checkout approval, the fee is still unpaid and confirmation remains blocked. Verified success records the receipt, settles the fee and makes the Revision eligible for Manager confirmation in the same transaction. Settlement leaves the request unconfirmed and starts no turnaround.
- [ ] Replaying the same charge under a different retry key changes nothing. A distinct charge for the settled fee enters reconciliation. Settlement creates no Wallet spend or grant, Order installment, Referral Reward or release request.
