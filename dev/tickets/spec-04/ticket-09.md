# Ticket-09: Present Price Offers only after valid intake

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Connect Orders to the [existing Price Offer and Quote flow](../../specs/spec-03.md). Determine completeness from validated answers, private references and applicable consent. Exercise real bot submissions through selection.

## Files that change

- Orders completion checks, Quotes presentation and selection, Persian bot transitions
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-07](ticket-07.md), [Ticket-08](ticket-08.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Complete all six offerings through the bot. Cover both paper sources, all three comments modes, findings, data alone and affirmative consent. Each completed path shows both current totals and durations.
- [ ] Request pricing directly before completion, including with a forged completion flag, a missing required file or absent required consent. No Price Offer or Quote is created.
- [ ] With initial rates, a master’s thesis proposal shows 700 Stars for seven days and 850 for three. A master’s thesis shows 2,500 for 21 days and 3,300 for seven.
- [ ] Resume a completed form after cache loss and select Rush. For the master’s proposal verify one Quote and two obligations of 425 Stars. A new form can start without altering that Order.
- [ ] Race discard against selection. A discarded draft cannot acquire a Quote. If selection wins, discard cannot cancel the quoted Order or remove its answers, evidence or obligations.
