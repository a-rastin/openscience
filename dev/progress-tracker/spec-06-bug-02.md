# Spec-06 / Bug-02: Timeout can permanently block a customer's checkout

[Bug-02](../code-review/spec-06/bug-02.md) · [Spec-06](../specs/spec-06.md)

**Status:** fixed

## What changed

- Pre-checkout approval could commit in PostgreSQL before Telegram received the answer, and a validation timeout or failed Telegram answer left no durable record that delivery was unknown. The approved attempt could not be cancelled, expired or replaced, kept its Wallet reservation and blocked later pre-checkout queries. The handler now reports `delivered` and `unknown` outcomes to the backend with a bounded timeout, treats malformed or stalled responses as unknown, reports unknown when the Telegram approval answer fails and raises `DeliveryError`, while confirmed rejections stay unreported. (`bot/handlers.py`, `handle_pre_checkout_query`, `bot/backend.py`, `HttpBackend.report_pre_checkout_outcome`)
- `PaymentAttempt.approval_delivery` records delivery state with a constraint allowing empty, `pending`, `delivered` and `unknown`, added in migration `0011_paymentattempt_approval_delivery`. `handle_precheckout` marks approval `pending`; `record_precheckout_outcome` marks a delivered approval `delivered`, and an unknown outcome moves the attempt to `pending` and records one deduplicated `attempt_uncertain` reconciliation case with reason `approval_delivery_unknown`, preserving the Wallet reservation and leaving confirmed rejections without a case. (`payments/models.py`, `payments/services.py`, `payments/migrations/0011_paymentattempt_approval_delivery.py`)
- Private update dispatch accepts `pre_checkout_outcome` and the HTTP backend reports it under an update-scoped retry key. Added handler, Django persistence and PostgreSQL integration regressions plus the Python bot harness helper. (`access/views.py`, `bot/backend.py`, `tests/tdd/spec06-bug02-test01.py`, `tests/tdd/spec06-bug02-test02.py`, `tests/tdd/spec06-bug02-test03.test.ts`, `tests/harness/precheckout_bot.py`)

## Test evidence

- `tests/tdd/spec06-bug02-test01.py` — Pre-checkout distinguishes a delivered approval, a confirmed rejection, a malformed backend response, a validation timeout and a failed Telegram answer, asserting the Telegram answer and reported outcome for each case including the Persian rejection error.
- `tests/tdd/spec06-bug02-test02.py` — Rejections leave an active attempt without a reconciliation case, delivered approvals stay active as `delivered`, and duplicated unknown outcomes move an approved attempt to `pending` with one `attempt_uncertain` case carrying the query and update evidence.
- `tests/tdd/spec06-bug02-test03.test.ts` — Reproduces a pre-checkout response delayed past the bot timeout after PostgreSQL commits approval, asserting the committed attempt is `active` with `pending` delivery, the bot rejects safely, the attempt becomes `pending`/`unknown` with one `approval_delivery_unknown` reconciliation case, cancellation returns `AttemptAlreadyApproved`, expiry leaves it pending and the Wallet ledger is unchanged.
- `tests/harness/precheckout_bot.py` — Runs the bot pre-checkout handler against `HttpBackend` with a recording Telegram session for the delayed-response integration scenario.

Implementation history includes failing-test commit `5ee31ea` and passing-fix commit `afc7146`.

## Files and areas touched

- `bot/handlers.py`: report delivered and unknown pre-checkout delivery outcomes with a bounded timeout.
- `bot/backend.py`: expose `report_pre_checkout_outcome` with an update-scoped retry key.
- `access/views.py`: dispatch private `pre_checkout_outcome` updates to payments.
- `payments/models.py`, `payments/services.py`, `payments/migrations/0011_paymentattempt_approval_delivery.py`: persist approval delivery state and surface unknown deliveries as reconciliation cases.
- `tests/tdd/spec06-bug02-test01.py`, `tests/tdd/spec06-bug02-test02.py`, `tests/tdd/spec06-bug02-test03.test.ts`, `tests/harness/precheckout_bot.py`: handler, persistence and PostgreSQL timeout regressions.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-06-bug-02.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
