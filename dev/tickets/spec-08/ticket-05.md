# Ticket-05: Restore declined Deposit Wallet allocations

[Spec-08 · Order review, deadlines and declined Deposits](../../specs/spec-08.md)

## What to build

Process the Wallet portions of a declined Deposit through the existing [Wallet reversal](../spec-05/ticket-07.md). Link each completed portion to its compensating entry and show the remaining amount while other sources are pending.

## Files that change

- Payments refund worker and progress views, Wallet reversal and ledger evidence
- Wallet restoration, restrictions and recovery scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario declining a Wallet-funded Order against isolated PostgreSQL. Run durable work and check the Persian Wallet balance, Order history and Manager refund detail.

- [ ] Set a thesis writing Base Price of 850 Stars before standard selection. Settle the 425-Star Deposit with 100 thesis-only credits and 325 unrestricted credits. Decline after the Discount Code redemption deadline. Restore 100 and 325 to their respective grants, retaining both original spends and each allocation reference.
- [ ] With no other credit, verify 425 available for thesis writing and only 325 eligible for a proposal. Mark the Wallet-only refund complete at 425 with no Telegram refund request.
- [ ] Commit each restoration and its completion evidence atomically. Simulate a failed write, then retry and race duplicate jobs. Verify exactly one compensating entry per allocation and no additional credit after replay.
- [ ] For 100 restricted credits plus 325 external Stars, run only Wallet work after membership loss. Show 100 restored with ledger evidence and 325 pending separately to the Manager. After rejoining, the Customer sees the restored credit and outstanding refund. The Order remains declined and the refund incomplete.
