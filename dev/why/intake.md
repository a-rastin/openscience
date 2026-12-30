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
