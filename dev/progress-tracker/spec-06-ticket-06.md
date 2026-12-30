# Spec-06 / Ticket-06: Collect a payable Revision fee

[Ticket-06](../tickets/spec-06/ticket-06.md) · [Spec-06](../specs/spec-06.md)

**Status:** implemented

## What changed

- Added the `revisions` app with a `Revision` record tying a fee-bearing request to its owning Order, tracking fee status through `awaiting_fee`, `awaiting_confirmation`, `confirmed` and `delivered`, and recording `fee_settled_at`; linked `PaymentAttempt` to its Revision with migration `0010_paymentattempt_revision`. (`revisions/models.py`, `revisions/migrations/0001_initial.py`, `payments/models.py`, `payments/migrations/0010_paymentattempt_revision.py`, `openscience/settings.py`)
- Implemented `start_revision_fee` to lock the Customer and Revision, derive the fee amount and owner from the stored Revision, reject free Revisions, already-settled fees, inaccessible Revisions, mismatched caller-supplied amounts and competing active attempts, share the single active-attempt guard with other payment purposes, resume the same active Revision fee attempt, and return a Persian checkout view with zero applied Wallet credit, the full XTR fee and an invoice even when Wallet credit is available. (`payments/services.py`, `access/views.py`, `bot/handlers.py`)
- Implemented `_settle_revision_fee_locked` and extended `handle_successful_payment` and pre-checkout handling for `revision_fee`: verified success records one obligation-less receipt, marks the Revision `awaiting_confirmation` and sets `fee_settled_at`, settles the attempt and resolves matching cases in one transaction, leaving the request unconfirmed, starting no turnaround and creating no Wallet spend or grant, Order obligation, Referral Reward or release request. Replays change nothing and distinct charges for a settled fee enter reconciliation as `revision_fee_already_settled` conflicting cases. (`payments/services.py`)
- Added four spec-06 ticket-06 scenarios with `tests/tdd/index.md` entries. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec06-ticket06-test01.test.ts` — Revision fee checkout shows stored 100 and 350 Star fees with zero applied credit, full XTR invoices and no Wallet reservation or allocation despite sufficient Wallet credit.
- `tests/tdd/spec06-ticket06-test02.test.ts` — Checkout rejects free, already-settled, inaccessible and mismatched-amount requests and shares the one-active-attempt guard with top-up.
- `tests/tdd/spec06-ticket06-test03.test.ts` — Pre-checkout approval leaves the fee unpaid, a failed settlement rolls back atomically for retry, and verified success records one receipt and settles the fee into awaiting confirmation without confirming the Revision or changing Order turnaround fields.
- `tests/tdd/spec06-ticket06-test04.test.ts` — Replaying the same charge under another retry key changes nothing, a distinct charge enters reconciliation, and settlement creates no Wallet, Order obligation, Referral Reward or release-request effect.

Targeted new tests passed (`4 files / 4 tests`). Full Vitest suite: `178 passed` with `--no-file-parallelism`. Full pytest suite: `112 passed`. `makemigrations --check --dry-run` reported no changes. Implementation history includes commits `bb3ef03`, `e3df89e`, `328558c`, `88faa28`, `eda534a`, `4fc2e3c`, `39a7042`.

## Files and areas touched

- `revisions/models.py`, `revisions/migrations/0001_initial.py`, `revisions/apps.py`, `openscience/settings.py`: Revision model, status constraint and app registration.
- `payments/models.py`, `payments/migrations/0010_paymentattempt_revision.py`: attempt-to-Revision link.
- `payments/services.py`: Revision fee checkout, Persian view, rejection errors, receipt recording and atomic settlement/replay/reconciliation.
- `access/views.py`, `bot/handlers.py`: `pay:revision_fee:<revision>` routing, amount validation and Persian error messages.
- `tests/tdd/index.md`, `tests/tdd/spec06-ticket06-test01.test.ts` through `tests/tdd/spec06-ticket06-test04.test.ts`: four ticket-06 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/payments.md`, `dev/why/index.md`, `dev/progress-tracker/spec-06-ticket-06.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Spec-10 supplies the live payable-Revision eligibility and Manager confirmation seam using the settled fee status; confirmation and turnaround start remain outside payment settlement.
