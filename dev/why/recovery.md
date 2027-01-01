# Recovery

## Publish a cutoff after verification

**Id:** 9b618e01-6f7a-4cf7-ab20-6e454408b8b2
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** Spec 12 Ticket 06 acceptance criteria and commits `0ced224`, `5f8a063`, `77e1e2a`
**Revisit when:** the recovery store can verify and publish a recovery set in a single operation

The recovery host publishes a new usable cutoff only after it decrypts the full set, checks required members and hashes and can read the PostgreSQL archive. The previous verified set remains available when an upload fails verification.

Publishing a cutoff at capture or upload time would reset the reported age even if an interrupted transfer or corrupt archive left operators with only the older set. Verification ties the freshness alert to evidence that a set is usable.

## Persist authorized deletion intent before the local commit

**Id:** 74967400-698f-495e-804a-9d5398ad371e
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** Spec 12 Ticket 06 acceptance criteria, commits `cd8cf34` and `4132a89`, and the coordinated recovery points runbook
**Revisit when:** deletion commits and the off-host journal share a durability guarantee

Record authorized deletion intent in the encrypted off-host journal before committing the primary database transaction. If the primary disappears after the commit, a recovery operator can retrieve that intent and block restored copies before enabling reads or dispatch.

Exporting after commit would create a window in which losing the primary also loses the deletion from all surviving evidence. Writing to the journal first accepts a conservative trade-off. Isolated recovery may replay an authorized intent whose local commit outcome was uncertain, and an unavailable journal makes the live deletion fail and roll back.

## Require complete Stars history before financial reconciliation and replay

**Id:** b25939cf-de48-4b34-9aef-8040e7208ac8
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** Spec 12 Ticket 08 acceptance criteria, commits `2ba57b9`, `19cd516` and `339a26c`
**Revisit when:** Telegram provides a stable snapshot or cursor for bot Stars history

Verify the recovered bot's identity and read its entire Stars history before applying decisions. Require a complete review for the same cutoff before rebuilding work from the durable Inbox and Outbox. Once the history is complete, hold only the payments and refund sends with unresolved evidence so unaffected work can progress. [Stars reconciliation](../../OPERATIONS.md#reconcile-telegram-stars-before-reopening-traffic) · [Work rebuild and cutover](../../OPERATIONS.md#rebuild-work-and-resume-one-poller)

Applying an apparently valid page before checking the rest could settle a charge before discovering a conflicting record or a shifted page. Replaying pending work from an incomplete review could repeat an external effect that was missing from the restored database. Waiting for the complete history delays cutover when the read fails and preserves the ability to audit and retry without committing partial decisions.
