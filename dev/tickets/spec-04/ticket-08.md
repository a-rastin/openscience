# Ticket-08: Accept optional instructions and Discount Codes

[Spec-04 · Resumable intake for all six offerings](../../specs/spec-04.md)

## What to build

Add the [optional Persian questions](../../../idea.md) to both proposal forms, both editing forms and paper writing. Use the shared [Wallet redemption action](../../specs/spec-05.md). Until Wallet is available, verify the handoff with a test adapter and never report unconfirmed credit.

## Files that change

- Orders optional answers, Persian prompts and Wallet redemption handoff
- Private bot interface and scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-03](ticket-03.md), [Ticket-04](ticket-04.md), [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the Persian conversation.

- [ ] Each eligible form allows instructions and Discount Code entry to be skipped independently. Thesis writing shows neither question.
- [ ] Accept 500 words of text. Reject 501 words and attachments, including a file with a caption. Keep earlier answers and allow correction or skip.
- [ ] Send a supplied code through the same redemption action as Wallet for the verified Customer. Show the returned result without subtracting credit from the Price Offer.
- [ ] After a rejected code allow retry or skip without losing instructions. Retry an uncertain redemption with the same key. Resuming after confirmed redemption does not redeem again.
