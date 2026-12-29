# Ticket-06: Display Order details and permitted next actions

[Spec-01 · Persian bot access and Order history](../../specs/spec-01.md)

## What to build

Open an Order from history and show its current state, Deposit and Final Payment status, applicable deadlines and permitted actions in Persian. Read current facts from the owning modules described in the [system design](../../system-design.md). Keep deadline calculation, settlement and file release with those modules.

## Files that change

- Order detail query, DRF action references, Persian detail messages and date formatting
- Vitest scenarios under `tests/tdd/` and Python tests at the aiogram seam

## Blocked by

Blocked by: [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Follow the [shared request and test rules](../../specs/spec-02.md). Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for Telegram behavior.

- [ ] An Order awaiting review shows a settled پیش‌پرداخت and outstanding تسویه‌حساب without a delivery deadline. After Manager Acceptance, reopening it shows the agreed deadline.
- [ ] An editable thesis proposal title action disappears after Manager Acceptance. Replaying the old button cannot change the title. A stale version on an otherwise permitted edit returns 409 with the latest authorized version.
- [ ] An Order ready for Final Payment offers payment. A paid Order awaiting delivery does not offer another payment or claim successful delivery. A confirmed Revision shows its own deadline.
- [ ] An aiogram test renders `2025-03-20T21:00:00Z` as `۱۴۰۴/۰۱/۰۱ ۰۰:۳۰` in Tehran using the Solar Hijri calendar. The stored UTC instant remains unchanged.
- [ ] Reopening a detail or invoking an action rechecks membership and ownership. A foreign reference returns 404 with no state, installment information, deadlines or actions.
