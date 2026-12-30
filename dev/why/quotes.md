# Quotes

## Selection fixes one immutable Quote and two obligations atomically

**Id:** cb99a177-0af5-44af-9ecd-89e2a11d5595
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-03 implementation decisions and proof; ticket-05 acceptance criteria; commits dce805c, 64aa2c0
**Revisit when:** collection moves to a separate pricing snapshot, obligations can be revised after selection, or Wallet credits are allowed to change amounts owed

Selecting a current Price Offer in the locked Order/Rate transaction creates one `Quote` (one-to-one with Order) holding option, duration and total, creates separate `PaymentObligation` rows for `deposit` and `final_payment` with Deposit rounded half up and Final Payment the remainder, and moves the Order to `awaiting_deposit`. Quote terms cannot be rewritten, obligations cannot change quote, kind or amount, obligation rows are unique per Quote and kind, and repeating selection after the Order leaves `awaiting_selection` returns `price_offer_unavailable`. Retry keys store and replay the committed result; competing buttons or Manager edits resolve under the same locks so either a fresh Price Offer is required or one matching Quote and obligation pair commits.

**Reason:** spec-03 requires prices read and obligations created under one lock, preserving quoted amounts across catalog repricing, restart and Wallet changes instead of committing terms the Customer never saw. Persisting the split at selection time lets later collection consume fixed amounts and lets database constraints plus model guards prevent rewriting or duplicating financial records.

**Rejected alternative:** compute the Deposit/Final Payment split from current Catalog rates when payment happens, or keep one combined total obligation. Recomputing later lets a Manager edit or Wallet credit change what the Customer already accepted; a single total would lose the separate Deposit and Final Payment obligations required by Spec-06 and allow partial-payment duplication.
