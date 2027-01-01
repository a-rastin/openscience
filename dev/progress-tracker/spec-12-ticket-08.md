# Spec 12 / Ticket 08 · Reconcile payments and resume pending work

[Ticket 08](../tickets/spec-12/ticket-08.md) · [Spec 12](../specs/spec-12.md)

**Status:** implemented

## What changed

- With normal writes, polling and outbound jobs paused, `reconcile_recovery` verifies the restored bot identity and checks paginated Stars history against the recovery cutoff, restored attempts, receipts, refund portions and durable payment updates. An incomplete history is audited and blocks replay before financial decisions are applied. [Stars reconciliation runbook](../../OPERATIONS.md#reconcile-telegram-stars-before-reopening-traffic)
- Verified charges use the existing settlement path. Unmatched or conflicting evidence is quarantined for Manager review and holds affected payments through replay. Confirmed Telegram refunds complete existing external portions, and uncertain portions stay out of automatic sends. Completed Wallet portions retain their original ledger evidence.
- `replay_recovery` rebuilds work in an empty broker from ordered Inbox updates and due Outbox records after a complete review. Dispatch reclaims expired leases, and processing rechecks prior completion, ownership, membership and deletion state as applicable. The runbook covers resuming one poller and observing retries, replays, held payments and progress on unaffected Orders. [Work rebuild and cutover runbook](../../OPERATIONS.md#rebuild-work-and-resume-one-poller)

## Test evidence

| Scenario | Verified behavior | Red → green |
| --- | --- | --- |
| [01 · Lost attempt](../../tests/tdd/spec12-ticket08-test01.test.ts) | A charge missing its restored attempt holds checkout for the affected Customer. Another Customer can still obtain an invoice. | `397cd4c` → `3f82eca` |
| [02 · Verified Final Payment](../../tests/tdd/spec12-ticket08-test02.test.ts) | A charge on a later page settles once. Repeating reconciliation and replaying the update preserve one receipt, Wallet debit and Referral Reward. | `f20db2e` → `2da4cd3` |
| [03 · Overlapping page](../../tests/tdd/spec12-ticket08-test03.test.ts) | Overlapping pages leave history unresolved and record the failed review without applying partial evidence. | `07faf61` → `2ba57b9` |
| [04 · Refund portions](../../tests/tdd/spec12-ticket08-test04.test.ts) | Matching Telegram evidence completes the external portion. Unverified portions remain uncertain, and repeated reconciliation neither sends another refund nor restores Wallet credit twice. | `1848ac9` → `427c694` |
| [05 · Quarantined update replay](../../tests/tdd/spec12-ticket08-test05.test.ts) | Replaying checkout, pre-checkout approval and successful payment updates preserves the hold and creates no receipt for the disputed charge. | `b5aea7f` → `36037b3` |
| [06 · Empty broker rebuild](../../tests/tdd/spec12-ticket08-test06.test.ts) | Replay waits for completed reconciliation, reclaims an expired lease, and excludes completed work and held refunds. Processing enforces ownership, membership and deletion checks, and replay sends the eligible notification once. | `09d134e` → `19cd516` |
| [07 · Untracked external refund](../../tests/tdd/spec12-ticket08-test07.test.ts) | A post-backup refund with no restored refund obligation holds the affected payment and appears in the redacted audit evidence. | `3096ee0` → `3ee0a10` |
| [08 · Unverified Inbox payment](../../tests/tdd/spec12-ticket08-test08.test.ts) | The unverified payment is held for review, and a later non-payment update still processes. Replaying the payment creates no receipt. | `8b4deee` → `7ad4b73` |
| [09 · Wrong Telegram bot](../../tests/tdd/spec12-ticket08-test09.test.ts) | A different bot's history leaves the review unresolved and replay blocked. | `e3a7162` → `339a26c` |
| [10 · Refund queued after recovery](../../tests/tdd/spec12-ticket08-test10.test.ts) | A worker keeps a newly queued refund uncertain when its charge is quarantined and sends no Telegram refund. | `97f3dfa` → `cf262f4` |

- Each Vitest scenario failed for the missing behavior before implementation and passed individually with Kiri afterward.
- Seven targeted Python poller and refund tests passed. Django system checks passed, and `makemigrations --check --dry-run` found no drift. All four new Bash runbook examples passed syntax checks.
- Production cutover and a live Telegram recovery drill remain unverified.
