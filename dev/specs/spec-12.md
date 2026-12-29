# Spec-12: Private deployment, capacity and recovery

## Order of work

1. Build an isolated deployment and verify launch configuration.
2. Exercise load, failure detection and coordinated backups.
3. Rehearse restore and upgrades before enabling production traffic.

## Implementation Decisions

Run Caddy, Django, one aiogram poller, the dispatcher, Celery workers, PostgreSQL and Valkey under Docker Compose on the private VPS. Expose only the dashboard over public HTTPS. Persist database and private documents outside disposable containers. Keep secrets outside source control, Telegram credentials confined to Telegram adapters and bot-to-DRF credentials separate. Isolate test tokens, channels, data and storage.

Configure public and private channel IDs, public administrator access for the bot, private staff access, support contacts, terms and named Managers. Seed the catalog once. Check database reachability, polling progress, worker health and capacity.

Stream transfers, check temporary disk space and bound concurrency by memory, disk and Telegram limits. Measure peak update rate, checkout latency, oldest pending job, queued bytes, storage growth per day and failed sends. Scale workers when queues grow while retaining one poller.

Take coordinated encrypted off-host backups of PostgreSQL, documents and deployment configuration at least daily. Separate keys and alert before the latest usable recovery point exceeds 24 hours. Target restoration within one day.

Restore in isolation with writes, polling and outbound work disabled. Reapply deletions, check file hashes, Quote splits and ledger totals. Compare Telegram Stars transactions since the backup with receipts and refunds. Reconcile missing or uncertain charges before affected payments resume. Recover verified copies and flag gaps. Rebuild pending work without repeating financial effects. Resume one poller and monitor retries.

Before upgrading, verify a restorable backup, apply compatible migrations, roll workers and web processes, then replace the poller without overlap. Revert images only with compatible schema. Otherwise pause writes and restore.

## Files that change

Compose and Caddy configuration, deployment checks, backup and recovery procedures, monitoring, load and launch scenarios.

## Risks

A channel mirror cannot reconstruct ledger history. A restored queue can repeat external actions or resurrect deleted files.

## Proof

- Redeploy after a Manager rate edit. Verify persistence, network isolation, channel permissions and one receiver. Exercise membership loss and rejoining, mixed refund, paid delivery and Revision with isolated data.
- Load-test concurrent uploads and payments. Record queue growth and checkout response times. Verify safe rejection within ten seconds under pressure and backoff on Telegram throttling.
- Run a timed restore with a deletion, missing file, post-backup charge and unresolved refund. Verify access, reconciliation and replay safeguards. Record actual loss and recovery time against targets and test stale-backup alerting.

## Out of Scope

Traffic forecasts, multiple active pollers and public bot ingress.

## Further Notes

Use [system design §§14–17](../system-design.md) for operating constraints. Launch evidence comes from the isolated deployment and restore drill.
