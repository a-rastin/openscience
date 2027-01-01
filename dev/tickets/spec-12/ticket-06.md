# Ticket-06: Automate coordinated backups

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Produce an encrypted off-host recovery point at least daily. Track the age of the latest usable set across failed or incomplete runs. See [system design §16](../../system-design.md#16-security-audit-reports-and-recovery).

## Files that change

- Backup schedule, capture and verification commands, freshness alerts and key custody instructions
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: [Ticket-04](ticket-04.md)

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for an incomplete upload incorrectly resetting the age of the latest usable backup. Verify one behavior at a time.

- [ ] Capture PostgreSQL, private documents and deployment configuration at a consistent point. Record the cutoff, compatible release, file hashes and set membership. Exercise a file change during capture and verify database references agree with the captured versions.
- [ ] Encrypt before off-host transfer. Keep decryption keys separate from the backup and repository. Document authorized key retrieval and verify decryption and integrity in isolation.
- [ ] Preserve deletion evidence independently of the recovery point so a deletion after capture is available even if the VPS is lost. Verify retrieval without the original database.
- [ ] Schedule capture at least daily. Reject missing, corrupted or undecryptable sets and retain the previous usable point. Verify an interrupted transfer cannot replace it.
- [ ] Use a controlled clock to verify an alert before the last usable cutoff reaches 24 hours, including a missed run. Report absence of any usable point and clear the warning only after successful verification.
