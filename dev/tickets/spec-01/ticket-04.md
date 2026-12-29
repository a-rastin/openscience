# Ticket-04: Provide Persian navigation, terms and support

[Spec-01 · Persian bot access and Order history](../../specs/spec-01.md)

## What to build

Give Customers a right-to-left Persian menu with word labels from the [glossary](../../glossary.md). Route commands and buttons through the same access checks. Use the owning modules’ interfaces for destination data and leave their business rules to the corresponding specs.

## Files that change

- Bot command and menu adapters, Persian messages, Access terms and contact configuration
- Vitest scenarios under `tests/tdd/` and Python tests at the aiogram seam

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Follow the [shared request and test rules](../../specs/spec-02.md). Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for Telegram behavior.

- [ ] `/start` shows the menu. `/purchase`, `/subscriptions`, `/wallet` and `/price` reach the shop, Order history, Wallet and prices respectively. An aiogram test verifies equivalent button routes and the label «سفارش‌های من» for history.
- [ ] `/terms` displays configured terms. `/support` shows configured Telegram and email contacts. Changing the configuration changes the displayed values.
- [ ] Personal invitations and statistics route to [Referrals](../../specs/spec-07.md) for the current Customer’s link, invited Customer count and rewards. An opaque `/start` invitation token reaches Referrals without changing sender identity.
- [ ] Old menu buttons trigger a new membership check. Denied access still offers `/paysupport` without exposing protected information.
- [ ] No menu option starts an in-bot support conversation or grants access to the private document channel.
