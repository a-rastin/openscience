# Spec-01 / Ticket-06: Display Order details and permitted next actions

[Ticket-06](../tickets/spec-01/ticket-06.md) · [Spec-01](../specs/spec-01.md)

**Status:** implemented

## What changed

- Extended `Order` with `state`, `offering`, `version`, `accepted_at`, `due_at`, `revision_confirmed_at` and `revision_due_at`, added with migrations `0004_order_state_accepted_at_due_at`, `0005_order_offering_version` and `0006_order_revision_deadline` so detail reads current Order facts without introducing Payments, Delivery or Revisions records. (`orders/models.py`, `orders/migrations/`)
- Added the owner-scoped `orders.services.order_detail` projection and Persian detail messages: current state label, settled/outstanding Deposit and Final Payment status, delivery deadline only when both `accepted_at` and `due_at` are stored, own `مهلت اصلاحیه` deadline when a Revision is confirmed, and allowed actions derived from state. (`orders/services.py`)
- Added Tehran local Solar Hijri formatting via `orders.services.format_tehran_datetime`, converting stored UTC instants to `Asia/Tehran` with Persian digits (`2025-03-20T21:00:00Z` → `۱۴۰۴/۰۱/۰۱ ۰۰:۳۰`) while leaving the stored UTC value unchanged. The aiogram adapter renders the backend Persian detail message as-is. (`orders/services.py`, `bot/handlers.py`)
- Wired `order:<reference>` detail and `edit_title:<reference>:<version>` callbacks through the private update endpoint to the Orders detail service and title edit path, with ownership checked before action input validation. (`access/views.py`)
- Locked title edits with `select_for_update()` inside a transaction: the thesis proposal edit action is offered only in `awaiting_review`, edits after Manager Acceptance return 409 `title_locked`, stale versions return 409 `order_version_conflict` with the latest authorized title/version and `open_order_detail` action, and valid edits increment the version. A versionless legacy `edit_title:<reference>` callback returns the generic acknowledgement after ownership confirmation. (`access/views.py`)
- Gated payment actions so Final Payment is offered only in `ready_for_final_payment`; paid Orders awaiting delivery show no payment button and no successful-delivery claim, while a confirmed Revision renders its own deadline. (`orders/services.py`)
- Re-checked channel membership and Order ownership on every detail reopen and action invocation; departed members receive the membership denial, and foreign references return 404 with no state, installment information, deadlines or actions. (`access/views.py`)
- Recorded rationale for Order detail projection, Tehran Solar Hijri formatting, and locked versioned title edits. (`dev/why/access.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec01-ticket06-test01.test.ts` — An Order awaiting review shows a settled Deposit and outstanding Final Payment without a delivery deadline, then shows the agreed Tehran deadline after Manager Acceptance.
- `tests/tdd/spec01-ticket06-test02.test.ts` — The editable thesis proposal title action carries the Order version and disappears after Manager Acceptance; valid edits increment the version, a stale version returns 409 with the latest authorized version, and replaying the old button cannot change the title.
- `tests/tdd/spec01-ticket06-test03.test.ts` — An Order ready for Final Payment offers payment, a paid Order awaiting delivery hides payment and does not claim successful delivery, and a confirmed Revision shows its own deadline.
- `tests/tdd/spec01-ticket06-test04.py` — aiogram renders `2025-03-20T21:00:00Z` as `۱۴۰۴/۰۱/۰۱ ۰۰:۳۰` in Tehran using the Solar Hijri calendar while the stored UTC instant remains unchanged.
- `tests/tdd/spec01-ticket06-test05.test.ts` — Reopening Order detail and invoking actions rechecks membership and ownership; departed members are denied without mutation, and foreign references return 404 with no state, installment information, deadlines or actions.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `orders/`: `Order` detail fields and migrations `0004`–`0006`, Order detail projection, Persian state/installment/deadline messages, title editability rule, permitted action derivation, and Tehran Solar Hijri datetime formatting.
- `access/`: Order detail and versioned title-edit routing, row-locked edit transaction, 409 locked/conflict responses with latest authorized Order version, legacy versionless acknowledgement, and membership/ownership rechecks on detail and actions.
- `bot/`: `order_detail` rendering uses the backend Persian message when provided.
- `tests/tdd/`: five ticket-06 scenarios and index entries.
- `dev/why/`: Order detail projection, Tehran Solar Hijri formatting, and versioned title edit rationale records and index update.

## Follow-ups (later tickets)

- Replace the Order-derived installment projection with the Payments module's settlement records and payment processing when that module is implemented.
- Connect real Manager Acceptance and review flows to mutate `state`, `accepted_at` and `due_at`, and ensure acceptance locks title editing through the owning Order action interface.
- Delegate Revision confirmation and its deadline calculation to the Revisions module rather than storing and rendering Order fields directly.
- Route `pay:final_payment:<reference>` actions through real payment processing and keep delivery/file release with the Delivery module.
- Revisit action routing and title editing when Orders gain a shared mutation endpoint with explicit retry keys or actions extend beyond `awaiting_review`.
