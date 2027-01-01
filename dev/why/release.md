# Release

## Revert images only against a compatible schema

**Id:** a1024da9-35c6-4cd5-9812-ffcdcb6066e1
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** Spec 12 implementation decisions and Ticket 10 acceptance criteria; commits `0da61bc`, `c8d2f9a`, `bf923e1`
**Revisit when:** deployments can verify compatibility across more than one previous release or migrations become backward compatible

`deploy/release.py` verifies a restorable recovery point before touching the deployment, records migration or rollback compatibility and applies schema migrations or image rollback only with `compatible`. A compatible rollback restores the previous image while keeping the migrated schema. An incompatible rollback reports `failed_checks: ["rollback_compatibility"]` and `paused: true`, stops the poller, dispatcher, workers and Django, and resumes the previous image only after restoring the verified recovery point, running `reconcile_recovery` and `replay_recovery`, and confirming the incompatible schema is gone.

**Reason:** a previous image may not understand a migrated schema, so running it against incompatible columns risks failed reads or writes and corrupt state. Keeping the schema when it is compatible avoids discarding post-backup data, but an incompatible rollback must pause writes, polling and outbound work and restore the prior schema before the old image runs.

**Rejected alternative:** always restore a backup on rollback, or start the previous image against the migrated schema. Always restoring discards valid data when the schema is compatible; running against an incompatible schema can corrupt data or fail before recovery checks run.

## Gate production traffic on complete isolated rehearsal evidence

**Id:** ab6e1baa-cd7a-4ba1-b3c6-7b1a8773f2fe
**Type:** decision
**Status:** active
**Evidence:** confirmed
**Source:** Spec 12 Ticket 10 acceptance criteria; commits `5d71a59`, `1841168`
**Revisit when:** another release gate controls production traffic or the rehearsal evidence format changes

`deploy/release_decision.py` combines launch and load evidence, recovery JSON and upgrade reports, redacts the output and reports `decision: ready` and `production_traffic: true` only when all launch workflows, all load scenarios, passed recovery, a compatible isolated upgrade with a verified recovery point, a compatible rollback and a blocked/paused incompatible rollback are present. Missing or failed checks appear in `failed_checks` and the command exits nonzero. Fixture evidence cannot enable production traffic while live Telegram, remote-host backup transport, operator alert delivery and the production cutover rehearsal remain unverified.

**Reason:** enabling traffic from a subset of reports or a failed run can skip a required rehearsal, while an explicit fail-closed decision names every missing check and keeps the gate reproducible. Separating fresh deployment evidence from the isolated fixture prevents stale or incomplete results from being mistaken for production readiness.

**Rejected alternative:** manually review the launch, load, recovery and upgrade reports or allow traffic on partial evidence. Rejected because missing or failed checks can be overlooked and the isolated fixture does not measure the remaining live deployment checks.
