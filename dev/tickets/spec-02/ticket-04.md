# Ticket-04: Standardize private HTTP failures

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Give the bot a stable reason and permitted next action for each private HTTP failure. Route the Customer to a safe Persian prompt and preserve the original request when the outcome of a write is uncertain.

## Files that change

- Private DRF error responses, bot HTTP adapter and Persian prompts
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-03](ticket-03.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for the action shown to the Customer and the next request sent.

- [ ] Exercise malformed input (400), missing bot authentication (401), a denied action (403), an inaccessible Order (404), a stale edit (409) and a temporary dependency failure (503). Assert the specific reason and allowed next action for each case.
- [ ] Unknown and foreign Order references are indistinguishable. A stale authorized edit offers the latest version for review without automatically overwriting it.
- [ ] Simulate a timeout after commit and a temporary failure before commit. In each case the bot retries with the original key and input, and the Order changes once.
- [ ] Inject an exception containing a token, payment secret and private path. Neither the HTTP response nor the Persian prompt exposes those values, exception text or a traceback.
