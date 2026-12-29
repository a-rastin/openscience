# Spec-06: Telegram Stars checkout and settlement

## Order of work

1. Resolve the payable purpose and serialize attempts per Customer.
2. Display funding, validate pre-checkout synchronously and record payment evidence.
3. Settle once with all resulting changes or surface a reconciliation case.

## Implementation Decisions

Allow a Deposit against a Quote, Final Payment only when ready, a positive whole-Star Wallet top-up or a payable Revision fee. Only installments use [eligible credit](spec-05.md). Show total, duration where applicable, applied credit and external amount due before payment. Resume the same active attempt or identify it as blocking another purpose. Freeze funding and use a unique invoice payload. Settle fully covered installments directly.

Use XTR for all external amounts. Answer Telegram pre-checkout within ten seconds, rejecting if validation cannot finish safely. Match active payload, payer, currency and amount. Cancellation and expiry invalidate invoices only before approval. Approval alone leaves the obligation unpaid. Keep uncertain approved charges pending for reconciliation.

Match successful payment evidence independently of current membership. Deduplicate by Telegram charge ID and obligation, even across retry keys. Quarantine conflicting or unmatched receipts. Atomically post the receipt, credit spend, settlement and applicable consequences. Deposit opens review and closes invitation eligibility. Final Payment records any reward and queues release. Top-up creates one grant. A Revision fee permits confirmation.

## Files that change

Payments obligations, attempts and receipts, Telegram invoice and update adapters, checkout views, reconciliation work list and settlement scenarios.

## Risks

A delayed receipt can arrive after access lapses or after another checkout request. Starting a second attempt can charge twice.

## Proof

- Apply 100 credits to a 425-Star Deposit. Approve 325 XTR and verify no spend or review until success. Leave the channel and race duplicate successes. Observe one receipt, one spend and one review.
- Race a top-up and an installment. Only one attempt proceeds. Replay a top-up receipt and verify one grant. A fully covered Final Payment creates no invoice and still queues release.
- Reject wrong payer, payload, amount, currency, expired and cancelled attempts and slow validation. Exercise post-approval uncertainty and conflicting receipts without a second settlement.

## Out of Scope

Other currencies, partial external payments across several invoices and manual settlement flags.

## Further Notes

See [review and refunds](spec-08.md) for reversals and [Revision fees](spec-10.md) for eligibility.
