# Spec 12 / Ticket 07 · Restore business records and documents

[Ticket 07](../tickets/spec-12/ticket-07.md) · [Spec 12](../specs/spec-12.md)

**Status:** implemented

## What changed

- Restore verifies the recovery set and the release label of the local validation image. It extracts configuration for private reference and loads PostgreSQL and private documents into fresh storage. Networking, Customer and Manager application writes, polling, dispatch and outbound sends stay disabled. PostgreSQL defaults to read-only transactions after validation.
- Restore reapplies authorized deletions from the off-host journal before document recovery. It removes deleted bytes, skips stale queued copies and flags unverified channel removals. Every surviving file is checked against its File Reference. Missing or damaged files can be repaired with an authorized copy that matches the recorded checksum. Files with unresolved gaps remain unavailable.
- Validation checks the Quote split and compares Wallet ledger totals with grant, allocation and Manager adjustment records. The command writes redacted recovery evidence with the cutoff, compatible release, timing, Manager and audit IDs, checks, repairs and exceptions. The restored records stay isolated for Manager review and payment reconciliation. [Restore runbook](../../OPERATIONS.md#restore-business-records-and-review-exceptions)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Post-cutoff deletion](../../tests/tdd/spec12-ticket07-test01.test.ts) | The restored file stays unavailable, its bytes are removed, queued mirror work is skipped and the unverified channel removal stays pending. | `c7f26bf` → `4fc0238` |
| [Isolated business records](../../tests/tdd/spec12-ticket07-test02.test.ts) | Configuration stays inert, PostgreSQL has no network or published ports, queued work stays pending and write attempts on Customer, Manager and outbox records fail during review. | `ad99f97` → `961f5d5` |
| [Verified document copies](../../tests/tdd/spec12-ticket07-test03.test.ts) | A matching copy restores a missing file. A mismatched copy is rejected, damaged or missing bytes are reported and a deleted file cannot be restored from a copy. | `f4b4580` → `45daf53` |
| [Quote and Wallet integrity](../../tests/tdd/spec12-ticket07-test04.test.ts) | An 801-Star Quote has a 401-Star Deposit and 400-Star Final Payment. Validation identifies the reversed split and the Wallet with an incorrect spend. | `f364793` → `0bf8056` |
| [Redacted Manager evidence](../../tests/tdd/spec12-ticket07-test05.test.ts) | The private report links the cutoff, Manager and audit action to the checks and exceptions. Fixture personal details, credentials and document data are absent, and PostgreSQL stays read-only. | `0118552` → `3fbcb8e` |

- Each of the five Vitest scenarios failed before its implementation and passed afterward. The tests used local Kiri containers, a fixture application image, GnuPG and PostgreSQL.
- All five focused Python deletion tests passed. Django system checks passed, and `makemigrations --check --dry-run` found no drift.
- Production recovery and the payment reconciliation handoff remain unverified.
