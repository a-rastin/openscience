# Ticket-01: Start and validate Deposit checkout

[Spec-06 · Telegram Stars checkout and settlement](../../specs/spec-06.md)

## What to build

Let a Customer start the Deposit on their quoted Order in the Persian bot. Reuse the Quote obligation, Wallet reservation and Telegram pre-checkout handler. Persist the attempt and its funding before presenting the checkout summary and issuing an invoice for any Stars due. Use the same single active attempt rule for all payment purposes.

## Files that change

- Payments attempts, invoice payloads and lifecycle constraints
- Private bot interface, Persian checkout views, Telegram invoice and pre-checkout adapters, and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Spec-04 Ticket-09](../spec-04/ticket-09.md), [Spec-05 Ticket-06](../spec-05/ticket-06.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario starting a Deposit through private HTTP against isolated PostgreSQL. Verify Telegram behavior through the bot adapter.

- [ ] In private chat, derive the Customer from the verified sender and check current membership and Order ownership. Refuse a missing Quote, an inaccessible Order or an obligation that is already paid.
- [ ] For an 850-Star Rush Quote with a three-day turnaround, a 425-Star Deposit and 100 eligible Wallet credits, show the Quote total, selected duration, amount due for this installment, applied credit and 325 Stars due externally in Persian before payment. Issue an invoice for 325 XTR with a unique payload. Preserve the Quote and route a zero remainder to direct settlement in [Ticket-02](ticket-02.md) without issuing an invoice.
- [ ] Race identical starts and starts for different Orders. Commit at most one active attempt per Customer in PostgreSQL. Resume the same attempt with the frozen funding and invoice identity after restart or a Wallet balance change. Identify the active attempt when it blocks a different obligation.
- [ ] Answer pre-checkout synchronously within ten seconds, rejecting when validation cannot finish safely. Match the active payload, payer, XTR currency and amount. Reject wrong values, cancelled or expired attempts, and a competing approval for the same attempt. An identical retry returns the prior decision.
- [ ] Cancellation or expiry before approval invalidates the invoice and releases unspent credit once with its scope intact. Race cancellation or expiry against approval and observe one valid outcome. Approval keeps the obligation unpaid, posts no spend and keeps the attempt active.
