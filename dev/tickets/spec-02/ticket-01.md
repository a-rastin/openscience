# Ticket-01: Persist and resume Telegram updates

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Have the single aiogram poller pass the Telegram update ID and sender through the private HTTP interface. Keep the inbox and processing results in PostgreSQL. Resume unfinished work in Customer order after a restart. The bot needs no database credentials.

## Files that change

- Update inbox migration, private request handling, aiogram polling and backend adapters
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: None (can start immediately)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Use a Telegram adapter to observe polling offsets and supplement with Python tests at the aiogram seam.

- [ ] Receive updates 101 and 103 for one Customer. Interrupt 101 after durable receipt but before processing finishes. On restart, finish 101 before applying 103. No poll acknowledges 101 while it is unfinished.
- [ ] When a later update for another Customer finishes first, the offset still cannot pass an earlier unfinished update. Once all received updates through 103 have durable results, polling can resume at 104.
- [ ] Lose the response after a title edit commits. Redelivering that update ID recovers the recorded result and advances the Order version only once. A failed transaction leaves the update resumable.
- [ ] With a file transfer stalled, the poller can still handle new updates and route pre-checkout synchronously without waiting for the transfer. Leave checkout validation to [Spec-06](../../specs/spec-06.md).
