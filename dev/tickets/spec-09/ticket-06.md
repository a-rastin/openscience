# Ticket-06: Resolve uncertain sends and redeliver

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Distinguish an unknown Telegram outcome from a definite failure. Expose uncertainty for controlled resend and allow a Customer to retrieve an already delivered version. Preserve the first confirmed original delivery across all later attempts.

## Files that change

- Delivery attempt history, outbox recovery, Manager resend action, Audit and Customer retrieval
- Lost responses, controlled resend and redelivery scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-05](ticket-05.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario in which Telegram accepts a ZIP but the response is lost. Record the attempt, intended recipient, version and unknown outcome. Leave the paid Order pending without confirmed evidence or a Revision start.
- [ ] Recover the worker lease and replay the queued work. Neither automatic retry nor ordinary retrieval may silently resend an uncertain attempt. Show the Manager the uncertainty and risk of a duplicate physical message.
- [ ] Deny unauthorized resend. Race two authorized requests for the same unresolved attempt and verify one controlled resend with a redacted audit entry. Retain both the uncertain attempt and the later Telegram confirmation.
- [ ] Repeat the [release checks](ticket-05.md) immediately before controlled resend and Customer redelivery. Test departure after queueing, tampering and deletion. After rejoining, a valid retained version can be sent unchanged.
- [ ] Confirm the original resend with message ID 101 at 10:00 UTC and a later requested redelivery with ID 102 at 11:00 UTC on the same day. Preserve both attempts and keep ID 101 at 10:00 UTC as the eligibility start. A confirmed revised version under the same Order also leaves it unchanged.
