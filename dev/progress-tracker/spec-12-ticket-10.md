# Spec 12 / Ticket 10 · Rehearse upgrades and rollback

[Ticket 10](../tickets/spec-12/ticket-10.md) · [Spec 12](../specs/spec-12.md) · [Upgrade and rollback runbook](../../OPERATIONS.md#rehearse-upgrades-and-rollback) · [Launch checklist](../../LAUNCH_CHECKLIST.md#upgrade-and-rollback) · [Redacted rehearsal evidence](../release-rehearsal-evidence.md)

**Status:** implemented and verified in the isolated fixture; production traffic withheld

## What changed

- `deploy/release.py` supports isolated `upgrade` and `rollback`. It verifies a restorable recovery point before touching the deployment, refuses non-test Compose projects and containers, requires compatibility `compatible`, and records `current`/`candidate`, `recovery_point`, compatibility, outcome and `environment: test`. A compatible upgrade applies migration, replaces worker, Django and dispatcher images, stops the old poller and waits until it is gone before starting one replacement. A compatible rollback keeps the migrated schema and restores the previous image. An incompatible rollback blocks with `failed_checks: ["rollback_compatibility"]` and `paused: true`, stops the poller, dispatcher, workers and Django after isolation checks, and resumes the previous image only after restore, `reconcile_recovery` and `replay_recovery` finish against the restored schema.
- `deploy/release_decision.py` consumes launch and load text evidence, recovery JSON and raw or wrapped release reports, emits redacted JSON with `decision`, `production_traffic`, `version`, `evidence` and `failed_checks`, and requires all launch workflows, all load scenarios, passed recovery, an isolated compatible upgrade with a verified recovery point, compatible rollback, and blocked/paused incompatible rollback. It exits 0 only when ready.
- The [upgrade and rollback runbook](../../OPERATIONS.md#rehearse-upgrades-and-rollback), [deployment guide](../../DEPLOYMENT.md#upgrade-and-rollback), [launch checklist](../../LAUNCH_CHECKLIST.md#upgrade-and-rollback) and [release rehearsal evidence](../release-rehearsal-evidence.md) document the commands, checks, open blockers and recorded fixture results.

## Rehearsal results

- The compatible upgrade recorded distinct previous and candidate image digests, a verified recovery point for the running release and compatible migration. One spanning Telegram update was handled once with one inbox record and one payment receipt while the fixture observed old poller closure before replacement activity, with no receiver overlap. Health passed PostgreSQL, poller, dispatch, worker, temporary storage and persistent storage checks, Manager pricing remained 710 Stars, and one queued refund completed with one send attempt and one refund call.
- After an injected failed Order check the candidate returned 404. Compatible rollback reported `outcome: rolled_back` and `rollback_compatibility: compatible`, restored the previous image while keeping the compatible schema and 710-Star price, and returned Order detail 200 with healthy checks. Replaying the completed refund produced no second call.
- Incompatible rollback replaced the previous `base_price` schema with a candidate column. Rollback reported `outcome: blocked`, `failed_checks: ["rollback_compatibility"]` and `paused: true`, and stopped Django, poller, dispatcher and workers before recovery. Restore brought back the previous column without the candidate schema, `reconcile_recovery` reported complete Stars history, `replay_recovery` left zero inbox rows, and the old image resumed only after restore with healthy checks and a successful Order detail request.
- The release decision accepted only complete passing launch, load, recovery, compatible upgrade, compatible rollback and blocked-paused incompatible rollback evidence. Missing or failed launch, load, recovery or upgrade evidence blocked production traffic with each check in `failed_checks`.

## Test evidence

| Scenario | Verified behavior | Red → green |
| --- | --- | --- |
| [01 · Verified recovery point](../../tests/tdd/spec12-ticket10-test01.test.ts) | An upgrade without a verified restorable recovery point blocks before migration with `failed_checks: ["restorable_recovery_point"]`. | `748f17a` → `4b13fff` |
| [02 · Migration compatibility](../../tests/tdd/spec12-ticket10-test02.test.ts) | Unknown migration compatibility blocks with `failed_checks: ["migration_compatibility"]` even with a verified recovery point. | `597ac7f` → `1cda36e` |
| [03 · Single-receiver handover](../../tests/tdd/spec12-ticket10-test03.test.ts) | A compatible migration rolls pinned app images, stops the old poller before its replacement, and handles a spanning update once with one receipt and no receiver overlap. | `3a4ce8e` → `0da61bc` |
| [04 · Compatible rollback](../../tests/tdd/spec12-ticket10-test04.test.ts) | A failed Order check rolls back to the previous image while retaining schema, 710-Star pricing and healthy checks; replaying completed financial work sends no second refund. | `8ef0709` → `c8d2f9a` |
| [05 · Incompatible rollback](../../tests/tdd/spec12-ticket10-test05.test.ts) | Incompatible rollback pauses and stops app services, then restore, reconciliation and replay remove the incompatible schema before the previous image resumes. | `c53fa7f` → `bf923e1` |
| [06 · Release decision](../../tests/tdd/spec12-ticket10-test06.test.ts) | Missing or failed launch, load, recovery or upgrade evidence blocks production traffic; complete evidence produces redacted ready output. | `ea16599` → `5d71a59` |
| [07 · Runbook and evidence](../../tests/tdd/spec12-ticket10-test07.test.ts) | The runbook, deployment guide, launch checklist and evidence record document the rehearsal commands, reconciliation steps, failed checks and withheld production traffic. | `381f26e` → `1841168` |

All seven Vitest scenarios passed together with `OPENSCIENCE_TEST_OCI=kiri npx vitest run tests/tdd/spec12-ticket10-test0{1,2,3,4,5,6,7}.test.ts` (7 files / 7 tests, 284.71 seconds).

## Open production blockers

Live Telegram, remote-host backup transport, operator alert delivery and the production cutover rehearsal remain unverified. Production traffic stays withheld until fresh passed launch, load, recovery and upgrade evidence on the isolated deployment yields `decision: ready`, `production_traffic: true` and an empty `failed_checks` list from `deploy/release_decision.py`. The fixture run did not demonstrate production readiness. [Redacted rehearsal evidence](../release-rehearsal-evidence.md)
