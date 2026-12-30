# Spec-05 / Ticket-04: Redeem Discount Codes through Wallet and intake

[Ticket-04](../tickets/spec-05/ticket-04.md) · [Spec-05](../specs/spec-05.md)

**Status:** implemented

## What changed

- Added `DiscountCodeRedemption` and `WalletRedemptionPrompt` models with migration `0003_discountcoderedemption`: one redemption per Discount Code is enforced by a unique relation, each redemption stores its unique idempotency key and snapshots the code, amount, offering scope and linked grant, and a positive amount constraint backs the snapshot. (`wallet/models.py`, `wallet/migrations/0003_discountcoderedemption.py`)
- Added the production `ProductionRedemptionAction` adapter and `redeem_production_code` to lock the Customer, bind the idempotency key to the Customer and case-insensitive code, reject unknown, already redeemed and expired codes without credit, call `grant_credit` with the snapshotted offering scope in the same transaction as the redemption record, and resolve PostgreSQL uniqueness races to the committed result. (`wallet/redemption.py`, `wallet/redemptions.py`)
- Configured the shared `WALLET_REDEMPTION_ACTION` setting to default to the production adapter. (`openscience/settings.py`)
- Added a Persian Wallet redemption button and prompt through `wallet:redeem` and plain messages, confirmed redemption messages with the refreshed available balance, `discount_code_rejected` responses using the backend Persian message, and `MutationRetry` `wallet_redeem` binding so completed retries replay, uncertain attempts retry with the same key, and changed input returns 409. (`wallet/services.py`, `access/views.py`, `bot/handlers.py`, `wallet/redemptions.py`)
- Extended the harness restart control with test, production and unconfigured Wallet redemption modes, and added six spec-05 ticket-04 scenarios plus `tests/tdd/index.md` entries. (`tests/harness/global-setup.ts`, `tests/tdd/`)

## Test evidence

- `tests/tdd/spec05-ticket04-test01.test.ts` — Racing intake and Wallet redemption of one 80-Star code grants exactly one Customer 80 credits.
- `tests/tdd/spec05-ticket04-test02.test.ts` — Unknown, expired and already redeemed codes reject without credit while intake keeps earlier answers for correction or skip.
- `tests/tdd/spec05-ticket04-test03.py` — A ledger write failure leaves the code redeemable and retries under one key replay the committed result, reject changed input and cannot redeem again with a fresh key.
- `tests/tdd/spec05-ticket04-test04.py` — The grant snapshots amount and scope, later code edits or deadline passage neither change the grant nor reopen redemption, and an expired unredeemed code grants nothing.
- `tests/tdd/spec05-ticket04-test05.test.ts` — Confirmed Wallet redemption shows Persian credit, refreshes the balance and leaves Price Offer, Quote and installment amounts unchanged.
- `tests/tdd/spec05-ticket04-test06.test.ts` — Intake and Wallet redemption check membership and credit only the verified sender.

Targeted Vitest run: `4 files / 4 tests passed`. Targeted pytest run: `4 passed`. Implementation history includes commits `616f970`, `433fc91`, `eebc690`, `d848a74`, `0db3fa5`, `ebf45be`, `3254d1c`, `44afc47` and `53e637f`.

## Files and areas touched

- `wallet/models.py`, `wallet/migrations/0003_discountcoderedemption.py`: redemption snapshot, global uniqueness, idempotency key and Wallet prompt records.
- `wallet/redemption.py`, `wallet/redemptions.py`, `openscience/settings.py`: production adapter, locked redemption service, key binding, race resolution and setting default.
- `wallet/services.py`, `access/views.py`, `bot/handlers.py`: Persian Wallet redemption control, prompt handling, retry binding, confirmed and rejected responses.
- `tests/harness/global-setup.ts`, `tests/tdd/`: production/unconfigured restart modes, six ticket-04 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-05-ticket-04.md`: changelog and ticket progress records.

## Follow-ups (later tickets)

- Later tickets reserve eligible credit for installments and support spending, release and reversal while preserving snapshotted offering scope.
