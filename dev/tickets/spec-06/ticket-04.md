# Ticket-04: Top up the Wallet with Telegram Stars

[Spec-06 · Telegram Stars checkout and settlement](../../specs/spec-06.md)

## What to build

Let a Customer enter a whole-Star top-up in the Persian Wallet view. Use the same Payments checkout and reconciliation flow as installments. A verified top-up creates a shop-wide Wallet grant linked to its Stars receipt.

## Files that change

- Wallet top-up purpose and settlement, Persian Wallet view and Telegram checkout
- Top-up, replay and competing checkout scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario starting a Wallet top-up through private HTTP against isolated PostgreSQL.

- [ ] Reject empty, zero, negative or fractional amounts. For a 100-Star top-up, show 100 Stars total, zero applied credit and 100 Stars due externally, even when Wallet credit is available. Send an invoice for 100 XTR.
- [ ] Race a top-up and a Deposit for the same Customer. Only one active attempt proceeds. Reopening the same active top-up resumes it with its original amount and payload.
- [ ] Approval leaves the balance unchanged. On verified success record the receipt and create one unrestricted 100-Star grant in the same transaction. Replay with another update ID and retry key, including after membership lapses. Observe one receipt and one grant.
- [ ] A top-up creates no Order installment settlement or Referral Reward. A conflicting top-up receipt enters reconciliation and adds no extra credit.
