# Spec-08: Order review, deadlines and declined Deposits

## Order of work

1. Show settled Deposits in the Manager review list and expose title edits to the owner.
2. Accept or decline the reviewed version under lock.
3. Track the resulting delivery deadline or refund portions to completion.

## Implementation Decisions

After Deposit settlement show awaiting review. Let the Customer edit the thesis proposal title during intake, after selection and through review. Preserve the Quote. Present the latest answers, source documents, Synthetic Data consent and funding to the Manager.

Manager Acceptance requires the reviewed version. Record the instant and add the selected duration in elapsed 24-hour days. Lock the title. Decline from review ends fulfillment, closes edits and initiates a full refund. Commit either decision with the Manager audit entry. Reject stale decisions with the latest version.

Track one refund portion per original allocation or external receipt. Restore each grant with its original restrictions. Refund Stars against the original Telegram charge, even after membership loss. Show pending amounts and evidence separately. Retry known failures through durable work. Check uncertain outcomes before repeating. Never repeat completed portions. Mark refunded only when completed portions equal the Deposit.

## Files that change

Orders review actions, Customer status and title views, refund records and worker, Manager work lists and decision scenarios.

## Risks

A Manager could accept an unseen title or a retry could duplicate the successful half of a mixed refund.

## Proof

- Race title editing and Manager Acceptance. An edit that wins requires fresh review. Acceptance that wins rejects the edit. Concurrent decline and acceptance cannot both succeed.
- Accept a three-day Rush Order two days after payment. Its deadline is 72 hours after acceptance. Neither payment nor later repricing changes it.
- Decline a 425-Star Deposit funded by 100 restricted credits and 325 XTR. Simulate a timeout after external refund. Observe 100 restored once and 325 pending until verified. Reconcile and verify full refund with no fulfillment.

## Out of Scope

Post-acceptance cancellation and unilateral changes to a Quote.

## Further Notes

[Delivery](spec-09.md) takes over accepted work. [Reports](spec-11.md) expose overdue Orders and unresolved refunds.
