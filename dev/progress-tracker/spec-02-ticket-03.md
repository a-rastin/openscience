# Spec-02 / Ticket-03: Protect concurrent edits and financial effects

[Ticket-03](../tickets/spec-02/ticket-03.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Required a valid last-seen Order version for title edits: a callback carrying a `title` with a missing separator, non-numeric version, or version below 1 returns 400 `invalid_order_version` without changing the Order, while the prompt-only `edit_title:<reference>` callback without a title still acknowledges. Existing row locks and retry handling serialize competing versioned edits under distinct retry keys so one succeeds and the other returns 409 `order_version_conflict` with the latest authorized Order. (`access/views.py`)
- Added a `PaymentEvent` partial unique constraint on `(kind, telegram_payment_charge_id)` excluding empty charge IDs with migration `0002_payment_event_charge_id_uniqueness`. (`payments/models.py`, `payments/migrations/0002_payment_event_charge_id_uniqueness.py`)
- Changed payment evidence recording to get or create by `kind` and non-empty Telegram charge ID, returning the first accepted record for concurrent, repeated, or conflicting evidence and inserting separate records for distinct or empty charge identifiers. (`payments/services.py`)
- Updated title-edit rationale and recorded payment evidence deduplication rationale. (`dev/why/access.md`, `dev/why/payments.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket03-test01.test.ts` — A title change without a valid last-seen version returns 400 and leaves the Order untouched while opening the edit prompt still works.
- `tests/tdd/spec02-ticket03-test02.test.ts` — Concurrent version 4 title edits with distinct keys let one succeed and return 409 with the latest authorized version 5; reopening shows the winning title.
- `tests/tdd/spec02-ticket03-test03.test.ts` — A locked Order refuses a current-version edit with `title_locked`, and a foreign reference returns 404 with no title or version.
- `tests/tdd/spec02-ticket03-test04.test.ts` — Concurrent and repeated successful payment evidence with one Telegram charge ID leaves one accepted record across conflicting evidence and restart.
- `tests/tdd/spec02-ticket03-test05.test.ts` — Distinct valid charge IDs remain independently recordable and events without a charge ID do not collapse.
- `tests/tdd/spec02-ticket03-test06.py` — Django rejects duplicate payment event charge IDs per kind while allowing empty identifiers, distinct charge IDs, and another kind with the same charge ID.

All six scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior.

## Files and areas touched

- `access/views.py`: title-edit input validation requiring a valid last-seen version.
- `payments/`: `PaymentEvent` uniqueness constraint and migration, and charge-ID deduplication in `record_event`.
- `tests/tdd/`: six ticket-03 scenarios and index entries.
- `dev/why/`: updated title-edit rationale and new payment evidence rationale plus index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-03.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Leave invoice matching and settlement to Spec-06.
- Hold ambiguous financial outcomes for reconciliation when financial workflows beyond evidence recording land.
