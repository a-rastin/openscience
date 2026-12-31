# Ticket-07: Review retention and delete copies

[Spec-09 · Private documents, readiness and delivery](../../specs/spec-09.md)

## What to build

Give Managers a periodic review of retained documents and an authorized deletion action. Keep deletion records effective across pending work and [isolated restore](../../specs/spec-12.md). Track channel copies whose removal cannot be confirmed.

## Files that change

- Manager retention view, Delivery deletion records, Audit, private storage, outbox and recovery checks
- Retention review, deletion races and restore scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-02](ticket-02.md), [Ticket-06](ticket-06.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

- [ ] Start with a failing Vitest scenario using a controlled clock and retained original and revised files. Advance through repeated review periods. Show retained versions and channel copy status to Managers. Review alone never expires access, even after the free Revision month.
- [ ] Reject unauthorized deletion. Commit the deletion record, access denial, cancellation of queued mirrors and sends, and redacted Manager audit entry together. Leave unrelated documents accessible. Repeating deletion cannot reopen access or duplicate completed work.
- [ ] Delete while a mirror is queued and a release is leased. Resume both workers and verify neither sends deleted bytes. Deny Manager downloads, Customer retrieval and controlled resend. Track a channel reference returned by an already in-flight copy for removal.
- [ ] Remove private bytes and request removal of each known channel copy. Simulate storage failure, Telegram timeout and denied removal. Keep access blocked, surface unresolved outcomes and retry outstanding cleanup without claiming unverified success. Do not promise removal from recipients’ devices.
- [ ] Restore a pre-deletion snapshot in isolation with outbound work disabled. Reapply the later deletion records before enabling reads or dispatch. Verify restored bytes and stale jobs cannot expose or recreate deleted copies, while an unrelated retained archive remains retrievable.
