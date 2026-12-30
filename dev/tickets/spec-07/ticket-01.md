# Ticket-01: Provide personal invitation links and statistics

[Spec-07 · Invitations and Referral Rewards](../../specs/spec-07.md)

## What to build

Use the [existing Persian navigation](../spec-01/ticket-04.md) to show each Customer their stable Telegram invitation link, attributed Customer count and total Referral Rewards earned. Read the totals from Referrals so spending Wallet credit cannot reduce reported earnings.

## Files that change

- Referrals link issuance and statistics, Access views and Persian bot navigation
- Invitation scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario opening the invitation view concurrently through private HTTP against isolated PostgreSQL. Check Persian output through the bot adapter.

- [ ] Concurrent first requests, later visits and a restart return the same link for one Customer. Two Customers receive distinct opaque tokens in links of the form `https://t.me/<bot_username>?start=<token>` for the configured bot.
- [ ] Check membership on each request and derive the Customer from the authenticated Telegram sender. A failed or inconclusive check reveals neither the link nor statistics.
- [ ] A new Customer sees zero invited Customers and zero earned Stars. With one invited Customer and two 100-Star Referral Rewards, show one invited Customer and 200 Stars earned even after the inviter spends credit.
- [ ] Verify that another Customer’s records do not affect either total. The Persian views disclose no invited Customer identities, research content or individual payment details. Logs contain no invitation tokens.
