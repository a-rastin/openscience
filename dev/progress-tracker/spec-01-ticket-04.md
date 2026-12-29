# Spec-01 / Ticket-04: Provide Persian navigation, terms and support

[Ticket-04](../tickets/spec-01/ticket-04.md) · [Spec-01](../specs/spec-01.md)

**Status:** implemented

## What changed

- Added a single-row `access.Configuration` model (`pk=1`) with `terms`, `support_telegram` and `support_email`, plus migration `0002_configuration` seeding default terms and blank contacts. (`access/models.py`, `access/migrations/0002_configuration.py`)
- Added Persian structured navigation in the private update endpoint: `/start` returns the main menu with right-to-left Persian labels and `view:*` actions, while `/purchase`, `/subscriptions`, `/wallet`, `/price`, `/terms` and `/support` route to distinct named views. (`access/views.py`)
- `/terms` and `/support` read the current `Configuration` row on every request so changing terms or contacts changes the displayed values. (`access/views.py`)
- Added the minimal `referrals` Django app with `InvitationLink`, `Invitation` and `Reward` models, initial migration, and services for stable personal links, invited Customer counts, reward totals, and `/start <token>` attribution that preserves the sender's identity. (`referrals/models.py`, `referrals/services.py`, `referrals/migrations/0001_initial.py`, `openscience/settings.py`)
- Routed `view:invitations` and `view:statistics` callbacks to Referrals services and `/start <token>` to invitation attribution while still returning the menu for the authenticated sender. (`access/views.py`)
- Extended the membership-denial payload with `support_command: "/paysupport"` so denied access still offers payment help without protected information. (`access/membership.py`)
- Changed the bot HTTP adapter to return structured payloads (or plain strings) without discarding 403/503 bodies, and updated aiogram handlers to render inline keyboard menus, view messages, join-link/check-membership denial controls, and structured callback replies as new messages. (`bot/backend.py`, `bot/handlers.py`)
- Added legacy Persian menu label translation at the bot seam so old inline-keyboard buttons route through the same `view:*` actions and fresh membership checks. (`bot/handlers.py`)
- Updated earlier ticket-01 through ticket-03 scenarios that used `/start` as a generic acknowledgement probe to send `سلام` now that `/start` returns the menu. (`tests/tdd/`)
- Recorded rationale for structured navigation payloads, configuration row ownership, denial controls, legacy label translation, and deferred Referrals rules. (`dev/why/access.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec01-ticket04-test01.test.ts` — Persian menu labels route shop, Order history, Wallet and prices to distinct destinations.
- `tests/tdd/spec01-ticket04-test02.test.ts` — Configured terms and support contacts update Persian views and start menu.
- `tests/tdd/spec01-ticket04-test03.test.ts` — Personal invitations and statistics route to Referrals while `/start` token keeps sender identity.
- `tests/tdd/spec01-ticket04-test04.test.ts` — Old menu button triggers a fresh membership check and denial offers `/paysupport` without protected details.
- `tests/tdd/spec01-ticket04-test05.py` — Menu buttons route to same destinations as commands while plain string replies still render.
- `tests/tdd/spec01-ticket04-test06.py` — Denied access renders safe membership controls and menus avoid support chat or private channel links.

All six scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `access/`: `Configuration` model and migration, structured menu/command/view routing, terms and support views, denial `support_command`.
- `referrals/`: minimal referral models, migration, and services for links, statistics, and attribution.
- `bot/`: structured payload backend adapter, inline-keyboard rendering, denial controls, legacy menu label routing.
- `openscience/`: registered `referrals` app.
- `tests/tdd/`: six ticket-04 scenarios, index entries, and `/start` probe updates in earlier scenarios.
- `dev/why/`: navigation, configuration, denial control, legacy label, and Referrals rationale records.

## Follow-ups (later tickets)

- Spec-07 owns full Referral rules: first-Deposit cutoff, cycle and late-attribution rejection beyond the basic self-link guard, replacement links, and reward granting during Final Payment settlement.
- Shop, Order history, Wallet, and prices currently return named Persian placeholder views; connect them to their owning modules as those specs are implemented.
- Terms and support contacts have no Manager editing interface yet, and `/paysupport` still reads local bot environment contacts rather than `access.Configuration`.
