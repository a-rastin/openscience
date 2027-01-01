# Ticket-01: Submit a Revision and determine eligibility

[Spec-10 · Free and paid Revisions](../../specs/spec-10.md)

## What to build

Let the Customer request a Revision from a delivered Order in Persian Order history. Use the [first confirmed original ZIP send](../spec-09/ticket-06.md) and the first valid submission to decide eligibility. Store the decision with the first request version. [Ticket-02](ticket-02.md) connects paid requests to checkout.

## Files that change

- Revisions records and constraints, Delivery evidence, private HTTP interface and Persian bot prompts
- Submission, calendar and concurrent entitlement scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Submit nonblank text as the owning Customer in private chat with current membership. Return the Revision reference, version, submission time, eligibility, fee and next action.
- [ ] Accept a validated Word document instead of text using [private upload checks](../spec-09/ticket-01.md). Reject empty content, disguised or oversized files and references from another Order. Invalid attempts create no Revision or free claim. A later valid submission uses its own time.
- [ ] Deny another Customer, failed or inconclusive membership checks and Orders without a confirmed original send. Readiness, payment, staff copies and uncertain sends do not start the month. Wait through a membership lapse and start only at Telegram’s successful original send after rejoining.
- [ ] Store instants in UTC. Add one Solar Hijri month at the same Tehran wall time, clamping to the last valid day. For first delivery at noon on 31 Shahrivar, accept noon on 30 Mehr for free. On an identical Order one second later require a fee. Opening the ZIP and redelivery leave the cutoff unchanged.
- [ ] Use the [offering fee schedule](../../system-design.md#13-calculations) for late requests or a previously claimed entitlement. Save a free request awaiting confirmation with one claim, or a paid request awaiting its fee. Leave the Order and Quote intact.
- [ ] Race two valid submissions with different retry keys for one Order. Commit one open Revision and at most one free claim atomically. Verify one claim for a timely first request and none for a late first request. Block a second request even while awaiting payment. Replay identical input once without another effect and reject changed input under the same key.
