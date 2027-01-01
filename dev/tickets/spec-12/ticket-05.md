# Ticket-05: Bound file transfers and protect checkout

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Exercise concurrent uploads and Stars payments on the isolated stack. Use the [file limits](../../system-design.md#6-end-to-end-behavior) and measured resource use to choose safe transfer concurrency. See [system design §14](../../system-design.md#14-mcp-queues-failures-and-capacity).

## Files that change

- Transfer adapters, worker concurrency settings, pre-checkout handling and repeatable load scenarios
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a slow transfer delaying a synchronous pre-checkout answer beyond Telegram’s deadline. Verify one behavior at a time.

- [ ] Stream transfers and check available temporary space before admitting work. Exercise low disk, constrained memory and concurrent transfers. Verify bounded concurrency, cleanup after interruption and no partial file marked available.
- [ ] Exercise the 20 MB Customer download and 50 MB outgoing ZIP limits at and above each limit. Reject oversized transfers without advancing intake or marking the Order ready.
- [ ] Run concurrent uploads and payments. Measure time until Telegram receives each answer. Approve valid attempts when validation completes and safely reject an unfinished validation within ten seconds. Verify approval alone settles nothing.
- [ ] Inject Telegram throttling and verify no retry before the requested delay. Keep failed release pending, back off transient failures and surface exhausted sends to a Manager.
- [ ] Record workload, resource limits, peak update rate, checkout timings, oldest pending age, queued bytes and failed sends. Add workers under backlog and demonstrate queue drainage with checkout still responsive and exactly one poller.
