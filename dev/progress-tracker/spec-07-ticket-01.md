# Spec-07 / Ticket-01: Provide personal invitation links and statistics

[Ticket-01](../tickets/spec-07/ticket-01.md) · [Spec-07](../specs/spec-07.md)

**Status:** implemented

## What changed

- Labelled Referral Reward totals in the Persian statistics message with the Stars unit while keeping counts read from `Invitation` rows and totals summed from `Reward` rows, so spending Wallet credit never reduces reported earnings. (`referrals/services.py`)
- Added legacy Persian menu labels `دعوت‌ها` and `آمار دعوت` to the bot callback mapping so they route to `view:invitations` and `view:statistics` and pass through the backend membership gate. (`bot/handlers.py`)
- Added four spec-07 ticket-01 scenarios and `tests/tdd/index.md` entries verifying stable personal links, Persian label routing, per-request membership checks with sender-derived Customer identity, and isolated Stars statistics with token-free logs. (`tests/tdd/`)

## Test evidence

- `tests/tdd/spec07-ticket01-test01.test.ts` — Concurrent first invitation requests, later visits and a restart return one stable configured Telegram link per Customer with distinct opaque tokens for different Customers, while the statistics message labels zero rewards in Stars.
- `tests/tdd/spec07-ticket01-test02.py` — Persian `دعوت‌ها` and `آمار دعوت` callback labels route through the bot adapter to `view:invitations` and `view:statistics` and render Persian replies with the link and Stars reward text.
- `tests/tdd/spec07-ticket01-test03.test.ts` — Invitation and statistics views check membership and reject left, restricted and inconclusive statuses without exposing invitation details, derive the Customer from the authenticated sender, and persist one invitation token per Customer.
- `tests/tdd/spec07-ticket01-test04.test.ts` — Statistics report invited Customers and earned Stars from Referrals after Wallet spending, isolate other Customers and research or payment details, and keep invitation tokens out of structured responses and logs.

Vitest could not run in this environment because `.venv` and Docker are unavailable. Targeted Python pytest scenarios passed (`4 passed`). Implementation history includes commits `8eda20f`, `1209fb7`, `4946160`, `8d24ca8`, `2dfbd98`.

## Files and areas touched

- `referrals/services.py`: Stars unit in the Persian statistics message while preserving Referrals-derived invited counts and reward totals.
- `bot/handlers.py`: legacy Persian invitation and statistics menu labels mapped to Referrals views.
- `tests/tdd/index.md`, `tests/tdd/spec07-ticket01-test01.test.ts`, `tests/tdd/spec07-ticket01-test02.py`, `tests/tdd/spec07-ticket01-test03.test.ts`, `tests/tdd/spec07-ticket01-test04.test.ts`: four ticket-01 scenarios and index entries.
- `changelog.md`, `dev/changelog.md`, `dev/why/access.md`, `dev/progress-tracker/spec-07-ticket-01.md`: changelog, rationale and ticket progress records.

## Follow-ups (later tickets)

- Spec-07 Ticket-02 enforces first eligible invitation attribution against the first settled Deposit and rejects replacement links, cycles and late attribution.
- Spec-07 Ticket-03 credits inviters within Final Payment settlement with one linked 100-Star Referral Reward per Order.
