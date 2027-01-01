# Operations, monitoring and troubleshooting

Health checks and operational measurements are private diagnostics for the
deployment team. Run them from the Django service or open the private Manager
dashboard page at `/admin/operations/health/` (only authenticated Managers with
MFA can reach it).

## Commands and check interval

```sh
docker compose --env-file deploy/test.env exec django python manage.py deployment_health
docker compose --env-file deploy/test.env exec django python manage.py deployment_drill
```

`deployment_health` prints each check, its status, corrective actions, failure
alerts and operational measurements, and exits non-zero while unhealthy.
`deployment_drill` runs the simulated failure scenarios `poller_progress`,
`dependency_failures`, `operational_metrics`, `storage_capacity` and `redaction`;
select one with `--scenario <name>`.

The check interval is `DEPLOYMENT_CHECK_INTERVAL_SECONDS`, defaulting to 60
seconds. A stalled component is detected once no progress has been recorded for
more than 60 seconds. Keep the dispatcher run interval below this check
interval. The poller records a heartbeat after every successful poll, including
successful empty polls, so an idle poller with recent empty polls stays healthy
(`idle`) while a running process whose poll loop stopped advancing becomes
`stalled`.

## Failure alerts and response

- **PostgreSQL**: restore database reachability and verify `DB_*` settings.
  Rerun `deployment_health`; dispatch and worker checks also fail while the
  database query fails.
- **Poller (`stalled`)**: keep exactly one poller. Restart the poller container,
  check Telegram `getUpdates` credentials and that the poller can reach Django,
  then confirm successful empty polls restore `idle`.
- **Dispatch (`stalled`)**: restart the dispatcher and check PostgreSQL and
  Valkey reachability. A dispatcher run with no due work still records progress;
  due unleased work older than the check interval is an alert.
- **Worker (`stalled`)**: check Celery worker health and Valkey connectivity,
  then verify a newly completed job clears the alert. **Add workers** when
  queues grow (oldest pending job age exceeds the check interval or pending
  work keeps increasing) while checkout latency stays responsive; scale worker
  concurrency or worker replicas, but keep one poller.
- **Temporary disk**: warning when free space on the temporary disk is below
  `DEPLOYMENT_MIN_FREE_BYTES` (default 256 MiB) or `DEPLOYMENT_MIN_FREE_RATIO`
  (default 10%). Free temporary transfer files before accepting uploads.
- **Persistent volume**: warning when free space on the private documents volume
  is below the same thresholds. Expand the persistent volume or move retained
  data before accepting more uploads; the warning clears when capacity returns.

## Operational measurements

The report shows these measurements with units and observation windows:

| Measurement | Unit | Observation window |
| --- | --- | --- |
| `peak_update_rate` | updates/min | last 24 hours, 1-minute buckets |
| `checkout_response_latency` | ms | last 24 hours, maximum pre-checkout validation latency |
| `oldest_pending_job_age` | seconds | current instant, oldest uncompleted outbox job |
| `queued_file_bytes` | bytes | current instant, distinct documents queued for mirror or release |
| `daily_storage_growth` | bytes/day | last 7 days, average per UTC day of new private file bytes |
| `failed_sends` | sends | last 24 hours, failed or uncertain notification and delivery attempts |

Tune the windows with `DEPLOYMENT_METRICS_WINDOW_HOURS` (default 24) and
`DEPLOYMENT_STORAGE_GROWTH_DAYS` (default 7).

## Privacy and redaction

Diagnostics are private to authorized Managers. Output and the operational view
are redacted: they never include Customer data, payment payloads, document names,
document contents, storage paths, credentials, bot tokens or channel IDs. Only
check names, statuses, counts, sizes, ages, units and corrective actions are
shown. Do not paste raw logs or tokens into incident notes.
