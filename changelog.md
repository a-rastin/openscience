---
name: changelog.md
---

# Changelog

All notable changes to this project are documented here. Earlier entries are in the [development changelog](dev/changelog.md).

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versioning follows [SemVer](https://semver.org/).

## [Unreleased]

### Added

- **[wallet]** Customers have a Wallet with credit that is usable only at Open Science and cannot be withdrawn. The Wallet shows available and allocated Star amounts separately, records grants with their source, Customer, offering scope and time, keeps an append-only signed ledger, and ignores a repeated grant source. (`wallet/models.py`, `wallet/services.py`, `wallet/migrations/0001_initial.py`, `access/views.py`)
- **[wallet]** Managers can add or deduct whole-Star Wallet credit from a Customer record with a required reason, correlation key and last-seen version. Adjustments run under a Customer lock, record signed ledger entries tied to grants, write a redacted Manager audit entry in the same transaction, replay identical retries once, reject conflicting or stale edits and keep credit grants, ledger entries and audit history read-only in the dashboard. (`wallet/services.py`, `wallet/admin.py`, `access/admin.py`, `audit/models.py`)
- **[wallet]** Managers can issue and edit Discount Codes for positive whole-Star amounts, shop-wide or scoped to one or more selected offerings, with an optional deadline and case-insensitive duplicate rejection. Edits lock the record, require the last-seen version, retain the code identity and return the current terms when stale; issuance and edits commit redacted Manager audit entries in the same transaction and roll back on audit failure. (`wallet/models.py`, `wallet/promotions.py`, `wallet/admin.py`, `wallet/migrations/0002_discountcode.py`)
- **[wallet]** Discount Code deadlines are displayed and parsed in Tehran local time using the Solar Hijri calendar while persisted as UTC instants, and removing an optional deadline survives reload. (`orders/services.py`, `wallet/admin.py`)
- **[wallet]** Customers can redeem Discount Codes through intake or the Persian Wallet using the shared production redemption action. Redemption enforces one use globally in PostgreSQL, checks membership and verified sender, rejects unknown, expired or already redeemed codes without credit, snapshots the amount and offering scope on the grant, binds retries to their key, shows confirmed Persian credit with a refreshed balance and leaves Price Offer, Quote and installment amounts unchanged. (`wallet/models.py`, `wallet/redemptions.py`, `wallet/redemption.py`, `wallet/migrations/0003_discountcoderedemption.py`, `wallet/services.py`, `access/views.py`, `bot/handlers.py`, `openscience/settings.py`)
- **[wallet]** Installment payments can reserve eligible Wallet credit for Deposit or Final Payment attempts, allocating grants with the fewest permitted offerings first (unrestricted counted shop-wide) with oldest-then-stable-ID tie-breaks, capping at the amount due and returning the Stars remainder. Reservations lock Customer credit so competing allocations and Manager debits never make available negative, resume attempts with their original frozen split after new credit arrives, reject conflicting attempt details and leave Quotes and obligations untouched. (`wallet/models.py`, `wallet/services.py`, `wallet/migrations/0004_walletreservation_and_more.py`, `tests/harness/outbox_runner.py`)
- **[wallet]** Cancelling or expiring an installment before approval releases its unspent allocations back to available credit under a Customer lock. Only allocated reservations transition to released, so replays release nothing twice, other attempts and pending or spent allocations stay intact, and no grant, spend or ledger entry is created. (`wallet/services.py`, `tests/harness/outbox_runner.py`)
- **[wallet]** Settling an installment posts signed Wallet spends against the original grants and allocations under Customer and allocation locks, with one spend enforced per allocation in PostgreSQL and released allocations rejected. Replaying settlement with a different retry key posts no second spend. (`wallet/models.py`, `wallet/services.py`, `wallet/migrations/0005_walletledgerentry_allocation_and_more.py`, `tests/harness/outbox_runner.py`)
- **[wallet]** Reversing spent installment credit posts compensating entries linked to the original grants and allocations, preserving original ledger entries and grant offering scope. Replays restore nothing extra and unspent or released allocations are rejected, leaving Quote and installment amounts fixed. (`wallet/services.py`)

### Fixed

- **[intake]** Submitting a Discount Code could leave a Telegram update unfinished and block later updates for the same Customer. Wallet unavailability and uncertain redemption now return a recoverable response and complete the update, so the Customer can skip the step, discard the draft, or return to the main menu. (`access/views.py`, `orders/intake.py`, `wallet/redemption.py`)
- **[intake]** Uncertain redemption attempts are saved independently and retried with the original Wallet idempotency key. Run `python manage.py reconcile_intake_discounts` to reconcile pending attempts, including attempts from discarded drafts. A Customer can also resubmit the same code while their draft is on the Discount Code step. (`orders/migrations/0014_intakediscountattempt.py`, `orders/management/commands/reconcile_intake_discounts.py`)
- **[intake]** A required document could become unavailable before the final answer, leaving the Customer with a completed draft and no Price Offer. Intake now checks required answers and evidence before completion. It returns the Customer to the first invalid or missing step and can reopen an affected completed draft without a Price Offer. (`orders/intake.py`, `orders/services.py`)
- **[intake]** A main researcher name longer than 255 characters could cause a database error and block later Telegram updates. Research proposal intake now validates the name against the Order field limit, so the Customer can submit a correction and continue. (`orders/intake.py`)
- **[intake]** Telegram document uploads required a pre-existing private file reference. Intake now downloads and checks each document, stores it privately, and registers it for the Order and current step. If an upload fails, the Customer stays on that step and can send a replacement. (`bot/handlers.py`, `orders/intake.py`, `orders/documents.py`)
- **[wallet]** An active research proposal intake could save a Wallet Discount Code as the proposal title. The Wallet prompt now receives the code and its retries, so the Customer can redeem the code and resume intake at the same step with their answers intact. (`access/views.py`)

### Verified

- Targeted PostgreSQL Vitest scenarios passed, all 73 pytest tests passed, and Django found no migration drift. See the [Bug 01 progress record](dev/progress-tracker/spec-04-bug-01.md).
- Spec 03 and Spec 04 passed 57 Vitest tests and 35 pytest tests. Both focused recovery cases passed. See the [Bug 02 progress record](dev/progress-tracker/spec-04-bug-02.md).
- The PostgreSQL Vitest scenario verified that intake rejects a 256-character name and saves a 255-character correction. All 73 pytest tests passed. See the [Bug 03 progress record](dev/progress-tracker/spec-04-bug-03.md).
- All 74 pytest tests passed, including the bot-to-Django regression for a proposal and its comments attachment. Django found no migration drift. See the [Bug 04 progress record](dev/progress-tracker/spec-04-bug-04.md).
- Targeted Wallet Vitest scenarios passed (3 files / 3 tests) and targeted pytest scenarios passed (9 tests). See the [Ticket 01 progress record](dev/progress-tracker/spec-05-ticket-01.md).
- Targeted Wallet Vitest scenarios passed (3 files / 3 tests) and targeted pytest scenarios passed (6 tests). See the [Ticket 02 progress record](dev/progress-tracker/spec-05-ticket-02.md).
- Targeted Discount Code Vitest scenarios passed (3 files / 3 tests) and targeted pytest scenarios passed (4 tests). See the [Ticket 03 progress record](dev/progress-tracker/spec-05-ticket-03.md).
- Targeted Discount Code redemption Vitest scenarios passed (4 files / 4 tests) and targeted pytest scenarios passed (4 tests). See the [Ticket 04 progress record](dev/progress-tracker/spec-05-ticket-04.md).
- Targeted installment reservation Vitest scenarios passed (2 files / 2 tests) and targeted pytest scenarios passed (5 tests). See the [Ticket 05 progress record](dev/progress-tracker/spec-05-ticket-05.md).
- Targeted installment release Vitest scenarios passed (3 files / 3 tests) and targeted pytest scenarios passed (3 tests). See the [Ticket 06 progress record](dev/progress-tracker/spec-05-ticket-06.md).
- Targeted Wallet spend and reversal Vitest scenarios passed (4 files / 4 tests) and targeted pytest scenarios passed (13 tests). See the [Ticket 07 progress record](dev/progress-tracker/spec-05-ticket-07.md).
- The focused Vitest regression passed for Wallet redemption and retry during active intake. See the [Spec 05 Bug 01 progress record](dev/progress-tracker/spec-05-bug-01.md).
