# Spec-10: Free and paid Revisions

## Order of work

1. Determine eligibility at first valid submission against a delivered Order.
2. Collect any fee and allow amendments until Manager confirmation.
3. Lock the request, set its deadline and deliver revised work under the same Order.

## Implementation Decisions

Accept text or a validated Word document from the owner. Start the eligibility month at the first successful original Telegram ZIP send. Add one Solar Hijri month at the same Tehran wall time, clamping to the final day of the target month. Include the cutoff instant. Readiness, payment, private copies, opening the file and redelivery cannot change the start.

Serialize submissions per Order. Allow one open Revision including while awaiting payment. Atomically claim the single free entitlement on a timely valid submission. For additional or late submissions charge 100 Stars for either proposal or proposal editing and 350 for thesis writing, thesis editing or paper writing. Require [Stars settlement](spec-06.md) before confirming a paid request.

Keep versioned amendments, allowing replacement text or Word files until confirmation. Preserve original submission time, eligibility and fee. Require the Manager to confirm the latest version. Record confirmation and a deadline exactly 96 hours later. Register revised files as a new version and close the Revision on confirmed delivery. Keep the original Order, Quote and entitlement history.

## Files that change

Revisions records and constraints, Customer submission and amendment views, Manager confirmation and delivery actions, calendar and concurrency scenarios.

## Risks

Elapsed thirty-day arithmetic can misclassify a timely request. An amendment race can lock content the Manager has never seen.

## Proof

- With first delivery at noon on 31 Shahrivar, accept noon on 30 Mehr for free. On another identical Order charge for one second later. Waiting for rejoining before first delivery consumes no time.
- Race two valid submissions. Verify one open request and one free claim. Amend after cutoff and confirm later. The request stays free and due 96 hours after confirmation.
- For all offerings verify late and additional fees, blocked confirmation before settlement, stale version conflicts and locked amendments after confirmation. Verify revised delivery adds no Final Payment, reward or new free month.

## Out of Scope

A new editing Order for a Customer-supplied document.

## Further Notes

Use the same [archive and send rules](spec-09.md) for original and revised deliveries.
