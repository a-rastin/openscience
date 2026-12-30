# Spec-04 / Ticket-08: Accept optional instructions and Discount Codes

[Ticket-08](../tickets/spec-04/ticket-08.md) · [Spec-04](../specs/spec-04.md)

**Status:** implemented

## What changed

- Added optional `instructions` and `discount_code` steps to both proposal forms, both editing forms and paper writing, in that order, while thesis writing omits them; each step can be skipped independently, `instructions` accepts up to 500 words, and both steps reject attachments including captioned files. (`orders/intake.py`)
- Added `IntakeDraft.discount_redemption` with migration `0013_intakedraft_discount_redemption` to persist a confirmed redemption result and replay it after completion without redeeming again. (`orders/models.py`, `orders/migrations/0013_intakedraft_discount_redemption.py`)
- Added the shared `wallet.redemption` seam resolved through `WALLET_REDEMPTION_ACTION`, with an unavailable adapter that returns `uncertain`, a stable per-draft idempotency key for uncertain retries, `DiscountCodeRejected` mapped to 400 `discount_code_rejected`, and `DiscountRedemptionUncertain` mapped to 503 `discount_redemption_uncertain` with `X-Telegram-Update-Status: failed` for same-key retry. (`wallet/redemption.py`, `openscience/settings.py`, `access/views.py`, `orders/intake.py`)
- Allowed plain-message intake routing to replay stored `intake_answer` results after the draft is no longer active, and added Persian bot prompts plus attachment forwarding for non-document attachment types. (`access/views.py`, `orders/intake.py`, `bot/handlers.py`)
- Added a test Wallet redemption adapter to the harness and five spec-04 ticket-08 scenarios to `tests/tdd/index.md` and the TDD suite. (`tests/harness/wallet_adapter.py`, `tests/tdd/`)

## Test evidence

- `tests/tdd/spec04-ticket08-test01.test.ts` — Each eligible form skips instructions and Discount Code independently while thesis writing shows neither.
- `tests/tdd/spec04-ticket08-test02.test.ts` — Instructions accept 500 words and reject 501 words and attachments including captioned files while preserving earlier answers and allowing correction or skip.
- `tests/tdd/spec04-ticket08-test03.test.ts` — A supplied Discount Code is sent through the shared redemption action for the verified Customer and its result is shown without subtracting credit from the Price Offer.
- `tests/tdd/spec04-ticket08-test04.test.ts` — Rejected codes allow retry or skip without losing instructions; uncertain retries reuse the same idempotency key and resumed confirmed redemptions do not redeem again.
- `tests/tdd/spec04-ticket08-test05.py` — Persian aiogram optional conversation prompts skip and code entry, rejects attachments and shows redemption results.

Targeted Vitest run: `4 passed` in 15.87s. Pytest targeted run for ticket-08: `1 passed`. Full pytest: `72 passed`. Full Vitest had two pre-existing unrelated failures. Implementation history includes commits `1a41bb8` (optional steps), `e1d21d0` (instruction limits and attachment rejection), `85a3f66` (confirmed redemption handoff), `4845951` (rejected, uncertain and resumed redemption) and `2e44f9d` (non-document attachments and Persian scenario), with scenario coverage in `0b904c1`, `fabb0dd`, `2e04977`, `b253b98` and `ad165ca`.

## Files and areas touched

- `orders/intake.py`, `orders/models.py`, `orders/migrations/0013_intakedraft_discount_redemption.py`: optional steps, validation and stored redemption replay.
- `wallet/redemption.py`, `openscience/settings.py`: shared redemption seam and fail-closed unavailable adapter.
- `access/views.py`, `bot/handlers.py`: redemption error responses, stored intake replay routing and Persian prompts/attachment handling.
- `tests/harness/wallet_adapter.py`, `tests/tdd/`: test Wallet adapter, four Vitest scenarios, one pytest scenario and index entries.
- `dev/changelog.md`, `dev/why/intake.md`, `dev/why/index.md`, `dev/progress-tracker/spec-04-ticket-08.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Replace the test Wallet adapter with the real shared Wallet redemption action once Wallet is available.
- Later review and storage work continue using stored optional answers and Discount Code redemption outcomes.
