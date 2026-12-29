# Ticket-02: Enforce public channel membership

[Spec-01 · Persian bot access and Order history](../../specs/spec-01.md)

## What to build

Check the configured public channel with Telegram’s `getChatMember` on every Customer interaction. Show a Persian join or retry prompt when access is unavailable. Keep payment help reachable throughout.

## Files that change

- Access membership checks, Telegram adapter, Persian prompts
- Vitest scenarios under `tests/tdd/` and Python tests at the aiogram seam

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Follow the [shared request and test rules](../../specs/spec-02.md). Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for Telegram behavior.

- [ ] Owners, administrators, members and restricted participants with `is_member=true` can proceed. Restricted nonmembers, departed and banned Customers receive a join link and a button that runs a fresh check.
- [ ] A Customer who leaves after paying cannot reopen a protected view with an old button. Rejoining and checking again restores access without changing payment state.
- [ ] A timeout or inconclusive result returns 503 with a retry action and no protected data, even after a successful check. Confirmed denial returns 403.
- [ ] An aiogram test opens `/paysupport` from the access prompt during denial and timeout. The response gives configured help contacts without Order or payment details.
- [ ] Membership failure does not discard incoming payment evidence or block pending refunds. Verify the routing separately from [settlement and refund processing](../../specs/spec-06.md).
