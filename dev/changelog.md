---
name: changelog.md
---

# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

## [Unreleased]

### Added
- **[access]** Private DRF update endpoint that authenticates a separate bot credential and resolves a durable `Customer` by Telegram sender ID. (`access/views.py`, `access/authentication.py`, `access/customers.py`, `access/models.py`, `access/migrations/0001_initial.py`)
- **[access]** Public channel membership gate using Telegram `getChatMember` for Customer interactions, with Persian join/fresh-check prompts on 403 and retry prompts on 503 for inconclusive checks. (`access/membership.py`, `access/views.py`, `openscience/settings.py`)
- **[bot]** aiogram 3 long-poller adapter forwarding message and callback sender IDs to the private endpoint and returning a Persian acknowledgement. (`bot/main.py`, `bot/handlers.py`, `bot/backend.py`)
- **[bot]** `/paysupport` command answered directly with configured Telegram and email support contacts without Order or payment details. (`bot/handlers.py`)
- **[orders]** `Order` and `FileReference` models with initial migrations for owner-scoped authorization records. (`orders/models.py`, `orders/migrations/`)
- **[access]** Private-chat gate returning 403 `private_chat_required` with a Persian prompt, plus owner-scoped Order and file reference lookups that hide foreign references behind an indistinguishable 404. (`access/chat.py`, `access/views.py`)
- **[bot]** Group message and callback handlers direct Customers to private chat without forwarding or exposing protected data, while `/paysupport` remains available in groups. (`bot/handlers.py`)
- **[test]** Isolated Vitest/PostgreSQL harness and five ticket-01 scenarios covering private requests and aiogram handlers. (`tests/harness/global-setup.ts`, `tests/tdd/`)
- **[test]** Fake Telegram Bot API server in the harness and five ticket-02 scenarios covering membership statuses, uncertainty, `/paysupport`, departure/rejoin, and payment/refund routing. (`tests/harness/global-setup.ts`, `tests/harness/state.ts`, `tests/tdd/`)
- **[test]** Seven ticket-03 scenarios covering private-chat Order access, ownership 404 indistinguishability, forwarded callbacks, group payments, swapped file references, and aiogram group behavior. (`tests/tdd/`)
- **[access]** Single-row `Configuration` model, migration, and Persian structured navigation: `/start` main menu plus `/purchase`, `/subscriptions`, `/wallet`, `/price`, `/terms` and `/support` views, with configured terms and support contacts read per request. (`access/models.py`, `access/migrations/0002_configuration.py`, `access/views.py`)
- **[referrals]** Minimal Referrals app with `InvitationLink`, `Invitation` and `Reward` models plus services for personal invitation links, invited Customer counts, reward totals, and `/start <token>` attribution preserving sender identity. (`referrals/models.py`, `referrals/services.py`, `referrals/migrations/0001_initial.py`, `openscience/settings.py`)
- **[bot]** Structured navigation rendering in aiogram: inline-keyboard menus, view messages, denial join/check controls, structured callback replies, and legacy Persian menu label routing through `view:*` actions. (`bot/backend.py`, `bot/handlers.py`)
- **[test]** Six ticket-04 scenarios covering Persian menu routes, configured terms/support, Referrals routing, old-button membership recheck, button/command parity, and safe denial/menu rendering. (`tests/tdd/`)
- **[orders]** `Order.created_at` with a `(customer, created_at)` index and migration for stable Order history ordering. (`orders/models.py`, `orders/migrations/0003_order_created_at_and_more.py`)
- **[access]** Owner-scoped Customer Order history with newest-first signed keyset pagination, Persian empty state without pagination controls, `صفحه بعدی` next-page control, and safe fail-closed cursor handling. (`access/views.py`)
- **[bot]** Persian Order history listing with opaque `مشاهده سفارش` Order controls and `order_detail` message rendering. (`bot/handlers.py`)
- **[test]** Five ticket-05 scenarios covering empty history, interleaved equal-timestamp pagination, foreign/malformed cursor rejection, aiogram Order opening/forwarding, and membership loss between pages. (`tests/tdd/`)
- **[orders]** `Order.state`, `offering`, `version`, `accepted_at`, `due_at`, `revision_confirmed_at` and `revision_due_at` fields with migrations `0004_order_state_accepted_at_due_at`, `0005_order_offering_version` and `0006_order_revision_deadline`. (`orders/models.py`, `orders/migrations/`)
- **[orders]** Owner-scoped Order detail projection with Persian state, Deposit and Final Payment status, delivery and confirmed Revision deadlines, permitted title-edit and Final Payment actions, and Tehran local Solar Hijri datetime formatting from stored UTC instants. (`orders/services.py`)
- **[access]** Order detail and versioned title-edit actions with row-locked transactions, edit lock after Manager Acceptance, and 409 version-conflict responses carrying the latest authorized Order version. (`access/views.py`)
- **[bot]** `order_detail` rendering uses the backend Persian Order detail message including deadlines and installment status. (`bot/handlers.py`)
- **[test]** Five ticket-06 scenarios covering awaiting-review detail and accepted deadline, title edit lock and version conflicts, payment action availability and Revision deadline, aiogram Tehran Solar Hijri formatting, and membership/ownership rechecks. (`tests/tdd/`)
- **[payments]** Payments module with durable incoming `successful_payment` and `refund_request` event records, recorded before acknowledgement and independently of channel membership while preserving complete evidence. (`payments/models.py`, `payments/services.py`, `payments/migrations/0001_initial.py`, `access/views.py`, `openscience/settings.py`)
- **[bot]** Explicit Telegram `successful_payment` forwarding as kind `successful_payment` and `refunded_payment` as `refund_request` without exposing evidence in replies. (`bot/handlers.py`, `bot/backend.py`)
- **[access]** Durable Telegram update inbox keyed by unique update ID that stores results for replay and preserves per-Customer ordering, returning 202 `pending` for later updates while an earlier same-Customer update is unfinished. (`access/models.py`, `access/migrations/0004_updateinbox.py`, `access/inbox.py`, `access/views.py`)
- **[bot]** Single aiogram update poller that forwards update IDs and senders to the private HTTP endpoint, advances the Telegram offset only through durably completed updates, processes updates concurrently, and routes pre-checkout queries synchronously. (`bot/poller.py`, `bot/handlers.py`, `bot/backend.py`, `bot/main.py`)
- **[test]** Six spec-02 ticket-01 scenarios covering durable replay, failed transactions, restart ordering across Customers, poller offsets, stalled transfers, and synchronous pre-checkout, plus a harness restart control. (`tests/harness/global-setup.ts`, `tests/tdd/`)
- **[access]** `MutationRetry` model and migration that bind a retry key to Customer, action and input, store the committed result and pending work IDs, require keys on title edits, replay identical retries, reject changed input with 409 `retry_key_conflict`, and serialize unique-key races. (`access/models.py`, `access/migrations/0005_mutationretry.py`, `access/views.py`)
- **[access]** Completed inbox replays recheck private chat and channel membership before returning stored results, preserving payment and pre-checkout bypasses. (`access/inbox.py`)
- **[bot]** Bot HTTP adapter sends a stable `Idempotency-Key` per Telegram update and preserves older backend handlers via signature introspection. (`bot/backend.py`, `bot/handlers.py`)
- **[test]** Ten spec-02 ticket-02 scenarios covering missing retry keys, committed replay with pending work IDs, simultaneous identical and changed-input requests, rollback retry, input conflicts, actor/action isolation, revoked-access replay, bot key reuse, and Django transaction rollback; added SQLite pytest settings. (`tests/tdd/`, `openscience/test_settings.py`, `pyproject.toml`)

### Changed
- **[bot]** Replaced `aiogram.Dispatcher` polling with the explicit `UpdatePoller` so unfinished updates can hold the Telegram offset while other activity continues. (`bot/main.py`, `bot/poller.py`)

### Fixed
- **[payments]** Incoming payment evidence was discarded by generic private-message handling and ignored payment/refund updates → bot now forwards complete payment evidence explicitly and the backend durably records it before acknowledging. (`bot/handlers.py`, `bot/backend.py`, `access/views.py`, `payments/services.py`)
- **[access]** Order history never supplied the `orders` field the bot rendered into Order buttons, so customers could not open listed Orders → backend now returns `buttons` with one owner-scoped `order:<reference>` control per displayed Order plus the next-page control, and the bot renders that single shared contract. (`access/views.py`, `bot/handlers.py`)
- **[access]** Signed JSON Order history cursors exceeded Telegram's 64-byte `callback_data` limit for multi-page histories → cursors are now short opaque server-side tokens bound to the owning Customer, keeping every generated callback within the limit. (`access/views.py`, `access/models.py`, `access/migrations/0003_orderhistorycursor.py`)
- **[bot]** Backend error responses without `message` crashed the bot handler and dropped customer replies → supported error reasons now render safe Persian messages with localized recovery controls, and stale actions can return to the main menu. (`bot/handlers.py`, `access/views.py`)
- **[referrals]** Personal invitation links hardcoded the bot username, pointing to the wrong bot whenever the deployed username differed → links now use a required, format-validated `TELEGRAM_BOT_USERNAME` setting and fail fast on invalid configuration. (`referrals/services.py`, `openscience/settings.py`)

### Security
- **[access]** Reject missing, incorrect, and Telegram-only bot credentials with 401 before Customer creation; ignore form identity claims; sanitize errors and logs to exclude credentials, exceptions, and private paths. (`access/authentication.py`, `access/customers.py`, `openscience/exceptions.py`)
- **[access]** Fail closed on inconclusive membership checks and withhold protected data on 403/503; exempt payment evidence and refund request updates from the membership gate so money in motion is not blocked. (`access/membership.py`, `access/views.py`)
- **[access]** Authorize Order views, opaque callbacks, and file references by owning Customer and Order; researcher name grants no access; denied actions leave records unchanged and queue no file send or payment, and group payment attempts fail with 403. (`access/views.py`, `access/chat.py`)
- **[access]** Recheck membership on old menu buttons and route every command/button through the same gate; denial payloads offer `/paysupport` join/check controls without protected details, and menus avoid in-bot support conversations or private document channel links. (`access/views.py`, `access/membership.py`, `bot/handlers.py`)
- **[access]** Bind Order history cursors to the owning Customer inside short opaque server-side tokens and fail closed with an indistinguishable 404 on foreign, tampered, or malformed cursors instead of falling back to an unrestricted query. (`access/views.py`, `access/models.py`)
- **[access]** Recheck membership and ownership on Order detail reopening and actions; foreign references return 404 without state, installment information, deadlines, or actions, and title edits check ownership before input validation and serialize concurrent edits with row locks. (`access/views.py`)

### Verified
- `tests/tdd/spec01-ticket01-test01.test.ts`, `tests/tdd/spec01-ticket01-test03.test.ts`, `tests/tdd/spec01-ticket01-test04.test.ts` (Vitest); `tests/tdd/spec01-ticket01-test02.py`, `tests/tdd/spec01-ticket01-test05.py` (pytest)
- `tests/tdd/spec01-ticket02-test01.test.ts`, `tests/tdd/spec01-ticket02-test02.test.ts`, `tests/tdd/spec01-ticket02-test04.test.ts`, `tests/tdd/spec01-ticket02-test05.test.ts` (Vitest); `tests/tdd/spec01-ticket02-test03.py` (pytest)
- `tests/tdd/spec01-ticket03-test01.test.ts`, `tests/tdd/spec01-ticket03-test02.test.ts`, `tests/tdd/spec01-ticket03-test03.test.ts`, `tests/tdd/spec01-ticket03-test04.test.ts`, `tests/tdd/spec01-ticket03-test05.test.ts` (Vitest); `tests/tdd/spec01-ticket03-test06.py`, `tests/tdd/spec01-ticket03-test07.py` (pytest)
- `tests/tdd/spec01-ticket04-test01.test.ts`, `tests/tdd/spec01-ticket04-test02.test.ts`, `tests/tdd/spec01-ticket04-test03.test.ts`, `tests/tdd/spec01-ticket04-test04.test.ts` (Vitest); `tests/tdd/spec01-ticket04-test05.py`, `tests/tdd/spec01-ticket04-test06.py` (pytest)
- `tests/tdd/spec01-ticket05-test01.test.ts`, `tests/tdd/spec01-ticket05-test02.test.ts`, `tests/tdd/spec01-ticket05-test03.test.ts`, `tests/tdd/spec01-ticket05-test05.test.ts` (Vitest); `tests/tdd/spec01-ticket05-test04.py` (pytest)
- `tests/tdd/spec01-ticket06-test01.test.ts`, `tests/tdd/spec01-ticket06-test02.test.ts`, `tests/tdd/spec01-ticket06-test03.test.ts`, `tests/tdd/spec01-ticket06-test05.test.ts` (Vitest); `tests/tdd/spec01-ticket06-test04.py` (pytest)
- `tests/tdd/spec01-bug01-test02.test.ts` (Vitest, 25 files pass with `npx vitest run --no-file-parallelism`); `tests/tdd/spec01-bug01-test01.py` (pytest)
- `tests/tdd/spec01-bug02-test01.test.ts` (Vitest, 26 files pass with `npx vitest run --no-file-parallelism`); `tests/tdd/spec01-ticket05-test04.py` (pytest)
- `tests/tdd/spec01-bug03-test01.test.ts` (Vitest, passes with `spec01-ticket05-test02.test.ts`, `spec01-ticket05-test03.test.ts`, and `spec01-bug02-test01.test.ts`); full `npx vitest run --no-file-parallelism` has a pre-existing unrelated failure in `tests/tdd/spec01-ticket05-test01.test.ts` due to a Telegram ID collision with `tests/tdd/spec01-ticket03-test04.test.ts`
- `tests/tdd/spec01-bug04-test01.py` (pytest, `1 passed`)
- `tests/tdd/spec01-bug05-test01.test.ts` (Vitest, `1 passed`); `tests/tdd/spec01-bug05-test02.py` (pytest, `1 passed`, with `spec01-ticket01-test05.py` and `spec01-ticket06-test04.py` also passing: `3 passed`)
- `tests/tdd/spec02-ticket01-test01.test.ts`, `tests/tdd/spec02-ticket01-test02.test.ts`, `tests/tdd/spec02-ticket01-test03.test.ts`, `tests/tdd/spec02-ticket01-test06.test.ts` (Vitest, `4 passed`); `tests/tdd/spec02-ticket01-test04.py`, `tests/tdd/spec02-ticket01-test05.py` (pytest, `2 passed`)
- `tests/tdd/spec02-ticket02-test01.test.ts`, `tests/tdd/spec02-ticket02-test02.test.ts`, `tests/tdd/spec02-ticket02-test03.test.ts`, `tests/tdd/spec02-ticket02-test04.test.ts`, `tests/tdd/spec02-ticket02-test05.test.ts`, `tests/tdd/spec02-ticket02-test06.test.ts`, `tests/tdd/spec02-ticket02-test07.test.ts`, `tests/tdd/spec02-ticket02-test10.test.ts` (Vitest, `8 passed`); `tests/tdd/spec02-ticket02-test08.py`, `tests/tdd/spec02-ticket02-test09.py` (pytest, `2 passed`)
