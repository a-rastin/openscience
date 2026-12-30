# Spec-06 / Ticket-01: Start and validate Deposit checkout

[Ticket-01](../tickets/spec-06/ticket-01.md) · [Spec-06](../specs/spec-06.md)

**Status:** implemented

## What changed

- Added `PaymentAttempt` plus migration `0006_paymentattempt` with unique reference and invoice payload, frozen amount due, credit applied and Stars remainder, XTR currency, status, approval identity and evidence, expiry, and constraints enforcing one active attempt per Customer, valid purpose and status, positive amount due and credit within amount due. (`payments/models.py`, `payments/migrations/0006_paymentattempt.py`)
- Added `start_deposit` to lock the Customer, Order and unpaid Deposit obligation, check ownership and Quote presence, expire due unapproved attempts, resume the same Deposit attempt with its frozen funding or raise `ActiveAttemptExists` with the blocking attempt, and otherwise reserve Wallet credit, mark zero-remainder Deposits for direct settlement, and issue a unique invoice payload only when Stars are due. (`payments/services.py`)
- Added `handle_precheckout` to match the active payload, payer, XTR currency and amount under a Customer lock, reject wrong, cancelled, expired, paid or competing approvals, return the prior decision for identical retries, and record approval identity and evidence without settling or spending. (`payments/services.py`)
- Added `cancel_attempt`, `expire_attempt` and due-attempt expiry to invalidate unapproved invoices, release reserved credit once with its scope intact, and protect approved attempts. (`payments/services.py`)
- Wired private `pay:deposit` and `pay:cancel` actions, the Order detail Deposit button, Persian checkout and error views, Telegram invoice delivery and a 9-second `asyncio.wait_for` pre-checkout deadline that rejects on failure. (`access/views.py`, `orders/services.py`, `bot/handlers.py`)
- Extended the harness runner with `payment-cancel` and `payment-expire` and added seven spec-06 ticket-01 scenarios with `tests/tdd/index.md` entries. (`tests/harness/outbox_runner.py`, `tests/tdd/`)

## Test evidence

- `tests/tdd/spec06-ticket01-test01.test.ts` — Starting an 850-Star Rush Deposit with a three-day turnaround, 425-Star installment and 100 eligible credits shows the Persian Quote total, duration, installment, applied credit and 325 Stars due, and issues a unique 325 XTR invoice.
- `tests/tdd/spec06-ticket01-test02.test.ts` — Pre-checkout matches the active payload, payer, XTR currency and amount, approves once while keeping the obligation unpaid and posting no spend, returns the prior decision on identical retry and rejects wrong or competing values.
- `tests/tdd/spec06-ticket01-test03.test.ts` — Cancelling or expiring an attempt before approval invalidates the invoice and releases scoped credit once without affecting other attempts.
- `tests/tdd/spec06-ticket01-test04.test.ts` — Racing cancellation or expiry against pre-checkout approval yields one valid outcome.
- `tests/tdd/spec06-ticket01-test05.test.ts` — Racing identical and different Deposit starts commits at most one active attempt per Customer, resumes the same frozen funding and invoice identity after restart or a Wallet balance change, and identifies the active attempt blocking another obligation.
- `tests/tdd/spec06-ticket01-test06.test.ts` — Checkout refuses a missing Quote, foreign Order, paid obligation and departed membership, while a fully covered Deposit routes to direct settlement without an invoice.
- `tests/tdd/spec06-ticket01-test07.py` — The bot adapter sends the Persian checkout summary and 325 XTR invoice, answers pre-checkout and rejects slow validation after the timeout.

Targeted Vitest run: `6 files / 6 tests passed`. Targeted pytest run: `2 passed`. Implementation history includes commits `d1aa7f5`, `1e85cd0`, `9b41e18`, `6b3ef26`, `47bce1e`, `18bfffb`, `3debeb3`, `f6422db`, `eea80ad`, `0ff6349` and `7bd79e3`.

## Files and areas touched

- `payments/models.py`, `payments/migrations/0006_paymentattempt.py`: attempt records, funding fields, approval evidence and lifecycle constraints.
- `payments/services.py`: Deposit start, frozen funding resume, active-attempt conflict, pre-checkout validation, approval and idempotent cancellation and expiry.
- `access/views.py`, `orders/services.py`, `bot/handlers.py`: checkout and cancellation actions, Deposit button, Persian prompts, invoice delivery and time-boxed pre-checkout.
- `tests/harness/outbox_runner.py`, `tests/tdd/`: `payment-cancel` and `payment-expire` test callers, seven ticket-01 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-06-ticket-01.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Spec-06 Ticket-02 consumes approved attempts and successful payment evidence to settle once, post Wallet spend and apply settlement consequences.
- Final Payment, top-up and Revision fee checkout reuse the active-attempt rule and invoice lifecycle in later spec-06 tickets.
- Approved attempts with uncertain payment outcomes remain pending for reconciliation in later spec-06 tickets.
