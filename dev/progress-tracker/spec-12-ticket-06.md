# Spec 12 / Ticket 06 · Automate coordinated backups

[Ticket 06](../tickets/spec-12/ticket-06.md) · [Spec 12](../specs/spec-12.md)

**Status:** implemented

## What changed

- Capture stops running application writers while it dumps PostgreSQL and copies available private documents. It checks each file against its File Reference and bundles the dump and verified bytes with deployment inputs, resolved configuration and a manifest of the cutoff, compatible release, members and hashes. The archive preserves the File Reference path when the bytes are reached through a symlink inside the private root. Capture still rejects path traversal and files outside the root. It starts the stopped processes before encryption and transfer.
- The recovery host verifies decryption, required members, hashes and PostgreSQL archive readability before accepting a new usable recovery point. The capture timer runs twice daily. An independent check runs every 30 minutes, warns at 20 hours, reports stale at 24 hours and reports when there is no usable point.
- Authorized deletion evidence is encrypted and transferred to an independent journal before the primary database transaction commits. An operator can retrieve the journal using the recovery key without the original database. [Coordinated recovery points](../../OPERATIONS.md#coordinated-recovery-points)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Interrupted upload](../../tests/tdd/spec12-ticket06-test01.test.ts) | An incomplete transfer preserves the previous usable cutoff and its age. | `0ced224` → `5f8a063` |
| [Missed run](../../tests/tdd/spec12-ticket06-test02.test.ts) | A controlled clock confirms missing, healthy, warning and stale states. Only a verified newer set clears the warning. | `d26db94` → `6abafb0` |
| [Coordinated capture](../../tests/tdd/spec12-ticket06-test03.test.ts) | A concurrent file change rejects the capture and application writers resume. A successful encrypted set contains the expected deployment members and private bytes that match the PostgreSQL dump. | `e2917fa` → `ecf4752` |
| [Off-host deletion journal](../../tests/tdd/spec12-ticket06-test04.test.ts) | An upload failure preserves the live file. A later authorized deletion yields encrypted evidence retrievable without the original database. | `cd8cf34` → `4132a89` |
| [Isolated verification](../../tests/tdd/spec12-ticket06-test05.test.ts) | Missing, corrupted and undecryptable sets are rejected. An older valid point remains available. | `f909ebf` → `77e1e2a` |
| [Independent schedules](../../tests/tdd/spec12-ticket06-test06.test.ts) | Persistent timers schedule twice-daily capture and half-hourly off-host freshness checks with alert wiring. | `b41d79e` → `9b12a0a` |
| [File Reference paths](../../tests/tdd/spec12-ticket06-test07.test.ts) | Capture archives bytes reached through an in-root symlink at the path stored in the File Reference. | `074053d` → `b239442` |

- All seven targeted Vitest scenarios passed together. The capture integration uses PostgreSQL and GnuPG with subprocess test adapters for Compose and SSH.
- A local smoke run used an isolated Docker Compose deployment with PostgreSQL, Valkey and Django. It captured a synthetic File Reference and confirmed Django resumed. The receiver accepted ciphertext over loopback OpenSSH through the restricted forced command, verified it with GnuPG and confirmed the archived bytes. A separate check confirmed the upload key could submit encrypted deletion evidence and was denied SSH retrieval of the journal.
- `systemd-analyze verify deploy/systemd/*.service deploy/systemd/*.timer` and `docker compose --env-file deploy/test.env.example -f compose.yaml -f deploy/compose.backup.yaml config --quiet` passed. Django system checks passed and the migration check found no drift.
- All 21 focused Python retention, recovery, operations and load tests passed. Broader runs reported 17 pytest failures and five Ticket 05 Vitest failures. The same failures reproduced at pre-ticket commit `88c2164`, including the Ticket 05 `deployment_load --version` argument conflict.
- Production timer execution, external operator alert delivery and deployment to a separate hosted recovery server remain unverified.
