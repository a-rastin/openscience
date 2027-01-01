# Ticket-05: Deliver revised files and close the Revision

[Spec-10 · Free and paid Revisions](../../specs/spec-10.md)

## What to build

Deliver the Manager’s revised ZIP as a new version under the existing Order. Close only the matching Revision after Telegram confirms the send to the owning Customer.

## Files that change

- Manager archive action, Delivery versions and send evidence, Revisions completion, outbox and Customer retrieval
- Revised delivery, recovery and subsequent Revision scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario using a confirmed Revision, isolated storage and a Telegram adapter. Register a new ZIP through the [Manager archive action](../spec-09/ticket-03.md). Reject an incomplete archive, mismatched Order or unconfirmed Revision. Preserve the original archive and earlier versions.
- [ ] Mark revised files ready and queue release for the matching version once. Keep the Revision open. A failed staff mirror remains retryable without blocking release. Require no new Final Payment.
- [ ] Apply [release checks](../spec-09/ticket-05.md) before every send. Test departure after queueing, checksum mismatch and deletion. Keep the Revision open after a blocked or failed send. Rejoin and send the intact ZIP unchanged. Use [controlled resend](../spec-09/ticket-06.md) for an unknown outcome.
- [ ] Record Telegram message ID, timestamp, recipient and archive version with completion. A successful original redelivery or send of an earlier version cannot close this Revision. Replay completion and verify one closure. Show the delivered version in Order history.
- [ ] Exercise free and paid Revisions. Preserve the Order, Quote, installments, Referral Reward history, original delivery evidence and entitlement history. After closure, submit again within the original month following a free Revision and verify a paid request. Neither revised delivery nor redelivery starts another free month.
