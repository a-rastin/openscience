# Ticket-02: Settle the Deposit and open Order review

[Spec-06 · Telegram Stars checkout and settlement](../../specs/spec-06.md)

## What to build

Settle a Deposit through Payments when Telegram confirms a matching charge or the frozen Wallet allocation covers the entire installment. Post all financial and Order changes together. Show the Customer the awaiting-review state and close invitation eligibility on the first settled Deposit.

## Files that change

- Payments receipt matching and settlement, Wallet spend integration, Order state and invitation eligibility
- Telegram success update adapter, Customer status and settlement scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md), [Spec-02 Ticket-03](../spec-02/ticket-03.md), [Spec-05 Ticket-07](../spec-05/ticket-07.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario matching a successful Telegram update through private HTTP against isolated PostgreSQL.

- [ ] Approve 325 XTR for a 425-Star Deposit with 100 reserved credits. Verify no spend, settlement or review before success. After membership lapses, accept matching success evidence and persist one receipt, spend the original 100-credit allocation, settle the obligation and move the Order to awaiting review in one transaction.
- [ ] Match verified payer, invoice payload, currency and amount to the approved attempt, and require a Telegram charge ID. Preserve the original funding and evidence for source-matched refunds.
- [ ] Race and replay matching successes under different update IDs and retry keys. Observe one accepted receipt per charge, one settlement per obligation and one set of effects. A failed settlement transaction leaves the obligation and reservation unchanged so the known success can be retried.
- [ ] When eligible Wallet credit covers the entire Deposit, settle it directly with the same Order effects. Observe one spend and no Telegram invoice or charge receipt, including under retries.
- [ ] Serialize first Deposit settlement against invitation attribution. Preserve a valid prior attribution and reject a later one. Persist the cutoff independently of the current payment or fulfillment state so a later refund cannot reopen eligibility.
