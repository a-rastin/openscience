# Spec-04 / Bug-01 — Discount Code submission blocked Customer navigation

[Review report](../code-review/spec-04/bug-01.md) · [Ticket 08](../tickets/spec-04/ticket-08.md) · [Spec 04](../specs/spec-04.md)

**Status** Fixed.

## What changed

- An unconfigured Wallet returns `discount_redemption_unavailable`. An attempt with an unknown outcome returns `discount_redemption_uncertain`. Both responses use HTTP 409 with `X-Telegram-Update-Status: completed` and let the Customer resume intake, skip the Discount Code, discard the draft, or return to the main menu. The Persian prompts describe the available actions.
- Migration `0014_intakediscountattempt` stores uncertain redemptions with their original Wallet idempotency keys. A replay of the original Telegram update returns the stored response. A new submission of the same Discount Code while the draft is still on that step retries against Wallet with the original key or reuses a confirmed or rejected outcome.
- Run `python manage.py reconcile_intake_discounts` to retry pending attempts independently of Telegram updates, including after the Customer discards the draft. The command records confirmed or rejected outcomes and leaves unresolved attempts available for later reconciliation.

## Test evidence

- [Ticket 08 scenario 04](../../tests/tdd/spec04-ticket08-test04.test.ts) covers rejected codes, same-code resubmission with the original Wallet idempotency key, and replay of confirmed redemptions.
- [Ticket 08 scenario 06](../../tests/tdd/spec04-ticket08-test06.test.ts) covers an unconfigured Wallet followed by menu navigation and skip, replay of a completed uncertain update, and reconciliation after discard. Running the reconciliation command twice produces one Wallet credit grant.
- Targeted PostgreSQL Vitest scenarios passed. All 73 pytest tests passed, and Django found no migration drift.

## Commit history

- `186dad9` reproduces the navigation block with an unconfigured Wallet. `53aee29` completes updates when redemption is unavailable.
- `1eacd18` reproduces the navigation block after an uncertain attempt. `d33a305` completes uncertain updates and adds independent reconciliation.
