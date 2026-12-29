# Payments

## Payment evidence is deduplicated by non-empty Telegram charge ID per kind

**Id:** 8f1c2d4e-6a7b-4c9d-9e0f-1a2b3c4d5e6f
**Type:** decision
**Type:** constraint
**Status:** active
**Evidence:** confirmed
**Source:** spec-02 implementation decisions; spec-02 ticket-03 acceptance criteria; commits bb777f0, e7c4950, 984cfd9, 155bec6, 5c0ace7
**Revisit when:** payments gain settlement or invoice matching beyond evidence recording, or Telegram guarantees one charge ID per financial effect across kinds

`PaymentEvent` has a partial unique constraint on `(kind, telegram_payment_charge_id)` excluding empty charge IDs. `record_event` looks up an existing event by `kind` and charge ID and returns it instead of inserting, so concurrent submissions under different retry keys or repeats after restart produce one accepted record and conflicting evidence does not overwrite it. Distinct valid charge IDs and events with an empty charge ID remain independently recordable.

**Reason:** financial uniqueness must hold independently of request replay keys and process state, since the same successful payment can arrive under different keys or after a restart and must produce one financial effect. Returning the first accepted record preserves its evidence instead of letting a conflicting duplicate replace it. Excluding empty charge IDs stops unrelated events that lack an identifier from collapsing into one record, and scoping uniqueness by kind allows a refund event to reference the charge ID of its successful payment.

**Rejected alternative:** rely on `Idempotency-Key` or update-ID deduplication for payments, make the charge ID unique including empty strings, or make the charge ID unique across all kinds. Retry-key deduplication does not cover distinct keys or direct repeats after restart; a plain unique constraint would treat all missing identifiers as duplicates; ignoring kind would block a refund request that references the same charge as its successful payment.
