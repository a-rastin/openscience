# Intake

## Discarding a draft preserves the linked Order and quoted obligations

**Id:** 441c66e6-258e-4e2f-88f9-c0788c2d7d66
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-04 implementation decisions; ticket-01 acceptance criteria; commits 6d21686, 1ee718e
**Revisit when:** intake drafts no longer map one-to-one to Orders, or discarded drafts gain a purge/retention policy

Discarding an active intake marks its `IntakeDraft` as `discarded`, records `discarded_at` and increments `version`, while leaving the `IntakeDraft` row and its linked `Order` intact. Later answers or discards against that draft reference resolve only active drafts and return `draft_not_found`, and starting a new draft creates a separate Order and draft without touching the discarded one.

**Reason:** an intake draft can belong to an Order that has already become a quoted Order with fixed obligations. Deleting the draft or canceling the Order would destroy financial records and break the rule that discard cannot cancel a quoted Order, while retaining the discarded status keeps late old-form actions from modifying a fresh draft and preserves an auditable trail.

**Rejected alternative:** delete the draft row on discard or cancel/delete its Order. Rejected because draft deletion would cascade answers and owner links needed to reject late old answers and audit the abandoned form, and Order deletion or cancellation would erase or invalidate Quote and Payment Obligation records.

## Discount Code redemption fails closed and retries with a stable draft key

**Id:** 61377976-92bc-4d91-a938-5f771639c103
**Type:** decision
**Type:** workaround
**Status:** active
**Evidence:** confirmed
**Source:** ticket-08 acceptance criteria; spec-05 Wallet redemption action; commits 85a3f66, 4845951
**Revisit when:** the shared Wallet redemption action is available in every environment or its idempotency semantics change

Discount Code answers go through the shared `wallet.redemption` seam resolved from `WALLET_REDEMPTION_ACTION`. Until Wallet is available, an unavailable adapter or any exception or malformed outcome is treated as `uncertain`, never as confirmed credit or a definite rejection. Confirmed results are stored on `IntakeDraft.discount_redemption` and replayed after completion, while rejection returns a dedicated error that lets the Customer retry or skip, and an uncertain attempt retries with an idempotency key derived from the draft reference and supplied code plus the client retry key so the same attempt cannot grant twice.

**Reason:** unconfirmed credit must never be reported to a Customer, and resuming or retrying an uncertain redemption must not create a second grant. Persisting the confirmed result also stops a completed intake replay from redeeming the same code again.

**Rejected alternative:** treat adapter failures as rejections or generate a fresh idempotency key on every retry. Rejected because a rejected-looking failure could hide a grant that actually succeeded, and a fresh key would let uncertain retries redeem the same code more than once.

## Pricing requires completeness derived from validated draft records

**Id:** 156ba75e-e456-44e7-bc1b-b6e26ad4f896
**Type:** decision
**Type:** constraint
**Type:** workaround
**Status:** active
**Evidence:** confirmed
**Source:** spec-04 implementation decisions and proof; ticket-09 acceptance criteria; commits 3faa3bc, 3c64b3d
**Revisit when:** all draft-less legacy Orders or fixtures are retired, or draft answer and file-reference validation moves

Price Offer presentation and selection derive intake completeness from the completed `IntakeDraft`: declared answers must be valid for the offering, required file references must exist for the owning Order, purpose and availability, Degree must match the Order, comments and thesis evidence branches must be satisfied, and an absent-evidence thesis requires matching recorded `SyntheticDataConsent`. Orders without a draft retain the stored `intake_completed` flag as a compatibility fallback for prepared legacy scenarios.

**Reason:** a stored completion flag or caller-supplied claim can be forged or retained when a required file or consent is missing, so pricing must check the durable intake records themselves. Selection rechecks the same completeness under the Order lock and discard locks the Order so a discarded draft cannot acquire a Quote and discard cannot cancel or strip a quoted Order.

**Rejected alternative:** trust `Order.intake_completed` or a Customer-supplied completion claim for pricing. Rejected because a forged flag or an incomplete draft missing required files or consent would produce a Price Offer or Quote without valid intake.
