# Ticket-02: Make mutations safe to retry

[Spec-02 · Reliable requests and background work](../../specs/spec-02.md)

## What to build

Use the existing thesis proposal title edit to prove retry behavior through private HTTP. Bind a mutation’s retry key to its authenticated actor, action and input, including the target and last seen version. Commit the result and any pending work identifiers with the change.

## Files that change

- Retry record migration, Django mutation handling, private DRF and bot request adapters
- Vitest scenarios under `tests/tdd/` and the isolated test harness

## Blocked by

Blocked by: None (can start immediately)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with Django transaction tests and aiogram tests for key reuse.

- [ ] A mutation without a retry key returns 400 and changes nothing. The bot retains the same key and input across retries of one action.
- [ ] Drop the response after editing version 4. Retrying the original request returns the committed version 5 result, including the same pending work identifiers, without another edit or a stale version error.
- [ ] Two simultaneous identical requests commit one change and return the same result. Rolling back a failed attempt leaves no successful result and permits a retry.
- [ ] Changing the title, target or submitted version under the same key and actor/action returns 409 without a write. Another actor or action cannot replay the original result.
- [ ] Recheck access before returning protected data. A Customer who loses access cannot retrieve an earlier Order response by replaying its key.
