# Ticket-07: Capture explicit Synthetic Data consent

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

When the Customer has neither findings nor data, display the Persian Synthetic Data terms and request explicit agreement. Preserve the evidence for [Manager review and manual labeling](../../specs/spec-09.md).

## Files that change

- Orders consent records and migration, Persian consent prompt and read-only Manager view
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-06](ticket-06.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Show the terms only after two negative answers. Refusal, silence and restarting the bot leave the Order ineligible for a Price Offer.
- [ ] Accept only an affirmative response from the owning Customer for the displayed terms and current Order step. Reject stale or foreign responses.
- [ ] Record the exact displayed wording, its version, Customer, Order and UTC acceptance time together. Replaying the response creates no duplicate evidence.
- [ ] Change the current terms and reopen the Order as a Manager. The original wording, version, identities and time remain readable and unchanged.
