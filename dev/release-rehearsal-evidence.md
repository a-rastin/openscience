# Release rehearsal and decision

The isolated upgrade and rollback rehearsal passed on 1 January 2027 using
Kiri, PostgreSQL 17 and Valkey. Release and rollback evidence came from
disposable images, a disposable database and a loopback Telegram adapter.
Launch, load and recovery evidence come from their recorded isolated fixtures.
Production traffic remains withheld until the open launch checks below are
measured and fresh passed evidence produces `production_traffic: true` from
`deploy/release_decision.py`.

## Upgrade and rollback results

| Scenario | Observed | Result |
| --- | --- | --- |
| Compatible upgrade and handover | The report recorded distinct previous and candidate image digests, compatible migration and a verified recovery point for the previous release. The candidate applied its migration, replaced application images and closed the old poller before the replacement returned its first update. | The spanning update produced one completed inbox record and one payment receipt. |
| Health, pricing and queued financial work | Health passed PostgreSQL, poller, dispatch, worker, temporary storage and persistent storage checks. Manager pricing remained 710 Stars. | One queued refund completed with one send attempt and one refund call. |
| Compatible rollback after a failed Order check | The failed candidate returned 404 for an existing Order. Rollback reported `outcome: rolled_back`, `rollback_compatibility: compatible`, restored the previous image digest and kept the compatible schema and 710-Star price. | The Order check returned 200 again, health passed, and replaying the completed refund produced no second call. |
| Incompatible rollback | The candidate renamed a price column used by the previous image. Rollback reported `outcome: blocked`, `failed_checks: ["rollback_compatibility"]` and `paused: true`, and stopped Django, poller, dispatcher and workers before recovery. | The restored database had the previous column and no candidate schema. `reconcile_recovery` reported complete Stars history, `replay_recovery` left no pending inbox rows, and the old image resumed with healthy checks and a successful Order detail request. |
| Release decision | The decision gate accepted complete passing launch, load, recovery, compatible upgrade, compatible rollback and blocked-paused incompatible rollback evidence. | Missing or failed evidence blocked production traffic with the failed launch, load, recovery or upgrade check named. |

The incompatible rollback scenario verified that the previous image ran only
after restore restored the compatible schema. Recovery fixture validation
details and the redacted measurements for launch, load and recovery remain in
their ticket records.

## Release decision blockers

The fixture upgrade and rollback evidence is recorded in the Ticket 10
progress record. Production traffic remains withheld because live Telegram,
remote-host backup transport, operator alert delivery and the production
cutover rehearsal have not been measured yet. Capture fresh passed `launch`,
`load` and `recovery` evidence on the isolated deployment, collect the
upgrade and rollback JSON reports, and rerun `deploy/release_decision.py`.
Enable production traffic only when it reports `decision: ready`,
`production_traffic: true` and an empty `failed_checks` list.

[Upgrade and rollback runbook](../OPERATIONS.md#rehearse-upgrades-and-rollback)
