# Ticket-07: Restore business records and documents

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Restore a coordinated set into an isolated environment. Keep normal writes, polling and outbound jobs disabled while checking business records and private documents. See [system design §16](../../system-design.md#16-security-audit-reports-and-recovery).

## Files that change

- Restore commands, integrity checks, deletion recovery, document recovery and Manager review procedure
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-06](ticket-06.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for a restored file becoming accessible despite a deletion recorded after backup. Verify one behavior at a time.

- [ ] Restore configuration, PostgreSQL and documents to clean storage without connecting to live resources. Prove Customer and Manager writes, polling, dispatch and outbound sends remain disabled throughout validation.
- [ ] Apply subsequent authorized deletions before allowing file access or mirror recovery. Verify removed bytes stay absent, queued copies are cancelled and unverified channel removals remain visible.
- [ ] Check every surviving file against its recorded hash. Recover a missing file from a verified copy and reject a mismatched copy. Flag unrecoverable gaps for Manager review and block release of affected files.
- [ ] Validate Quote splits and ledger totals against independent fixture values. An 801-Star Quote must have a 401-Star Deposit and 400-Star Final Payment. Detect a corrupted split and an incorrect Wallet balance.
- [ ] Record the recovery point, actor, checks, repairs and outstanding exceptions in redacted recovery evidence. Leave the environment isolated for payment reconciliation.
