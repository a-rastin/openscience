# Ticket-04: Monitor deployment health and capacity

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Make a stalled deployment distinguishable from an idle one. Provide a private operational view and a failure drill for the [deployment checks](../../system-design.md#17-deployment-and-operations). See [system design §14](../../system-design.md#14-mcp-queues-failures-and-capacity).

## Files that change

- Health checks, operational measurements, failure alerts and troubleshooting guide
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-01](ticket-01.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a stalled poller that still has a running process. Verify one behavior at a time.

- [ ] Distinguish successful empty polls from a stalled poll loop. Stop progress, then restore it and observe the health state change in both directions.
- [ ] Independently interrupt PostgreSQL connectivity, dispatch and worker processing. Detect each failure within the documented check interval and verify recovery using a newly completed job.
- [ ] Report peak update rate, checkout response latency, oldest pending job age, queued file bytes, daily storage growth and failed sends. Document units and observation windows. Verify values against known event times, file sizes and send outcomes.
- [ ] Simulate a low temporary disk and a nearly full persistent volume. Identify the affected storage and verify the warning clears after capacity returns.
- [ ] Keep diagnostics private and redact Customer data, payment payloads, document names and credentials. Document the response to each failure, including when to add workers.
