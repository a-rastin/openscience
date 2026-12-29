# Ticket-03: Enforce Customer ownership and private chat access

[Spec-01 · Persian bot access and Order history](../../specs/spec-01.md)

## What to build

Authorize each Order or payment interaction using the current sender and chat. Resolve opaque references against the owning Customer and Order before returning a view or passing an action to its owning module. Use isolated records to exercise authorization without implementing checkout or delivery.

## Files that change

- Access authorization, DRF reference lookups, aiogram chat and callback handling
- Vitest scenarios under `tests/tdd/` and Python tests at the aiogram seam

## Blocked by

Blocked by: [Ticket-01](ticket-01.md), [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Follow the [shared request and test rules](../../specs/spec-02.md). Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for Telegram behavior.

- [ ] A member can access their own Order in private chat. The same request in a group returns 403. The bot directs the Customer to private chat without displaying Order or payment details.
- [ ] An authenticated second Customer cannot read the Order even when named as its researcher. A foreign reference and an unknown reference give indistinguishable 404 responses.
- [ ] Forwarding an opaque button to another Customer cannot authorize an action. Swapping file references between Orders fails even when both Orders belong to the same Customer.
- [ ] Denied actions leave records unchanged and queue no file send or payment. Group payment attempts fail while `/paysupport` remains available.
- [ ] An aiogram test verifies that callback data exposes no private path or personal information. [Delivery](../../specs/spec-09.md) must recheck membership immediately before sending.
