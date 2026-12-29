# Ticket-05: Commit and dispatch background work

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Commit each notification, document mirror, file release or refund obligation in the same PostgreSQL transaction as its triggering change. Lease due outbox rows and dispatch their IDs through Valkey to Celery. Use isolated examples for workflows defined in later specs.

## Files that change

- Transactional outbox migration and due-work index, Django mutation results, dispatcher and Celery adapters
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: [Ticket-02](ticket-02.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Exercise Valkey and Celery in isolation with a controlled clock and Telegram adapter.

- [ ] For each of the four work types, a committed change produces a durable row with a unique effect key, target version, attempt count, next retry time, lease and completion time. A rollback leaves neither the change nor dispatchable work.
- [ ] Retrying a committed request returns the same pending work IDs. A repeated obligation with the same effect key creates no second row.
- [ ] With Valkey unavailable, the change and pending work remain committed. After recovery, a due unleased row can be dispatched without repeating the request.
- [ ] Start two dispatchers together. Only one leases a given due row. Future, completed and actively leased rows stay out of the queue. Celery receives the row ID without private document bytes or payment payloads.
- [ ] A worker can load the committed obligation by ID and perform a notification through the Telegram adapter. The caller never waits for Telegram.
