# Operations, monitoring and troubleshooting

Health checks and operational measurements are private diagnostics for the
deployment team. Run them from the Django service or open the private Manager
dashboard page at `/admin/operations/health/` (only authenticated Managers with
MFA can reach it).

## Commands and check interval

```sh
docker compose --env-file deploy/test.env exec django python manage.py deployment_health
docker compose --env-file deploy/test.env exec django python manage.py deployment_drill
docker compose --env-file deploy/test.env exec django python manage.py deployment_load
```

`deployment_health` prints each check, its status, corrective actions, failure
alerts and operational measurements, and exits non-zero while unhealthy.
`deployment_drill` runs the simulated failure scenarios `poller_progress`,
`dependency_failures`, `operational_metrics`, `storage_capacity` and `redaction`;
select one with `--scenario <name>`.

## Load scenarios and capacity limits

`deployment_load` runs repeatable load scenarios only on the isolated test
deployment and refuses production resources. Select scenarios with `--scenario
<name>` (repeatable), record the deployment version with `--version`, add
workers for backlog drainage with `--workers <count>`, and retain redacted
output with `--evidence <path>`. Output never includes tokens, channel IDs,
Customer data, payment payloads or document contents.

- `slow_upload_checkout` runs a slow transfer beside a synchronous pre-checkout
  answer, measures the answer time, approves valid attempts when validation
  completes, rejects unfinished validation within ten seconds and verifies
  approval alone settles nothing.
- `transfer_capacity` exercises streaming transfers, rejects low temporary disk
  and constrained memory before admitting work, bounds concurrency, cleans
  interrupted partial files and verifies no partial file is marked available.
- `transfer_limits` accepts exactly 20 MB Customer downloads and 50 MB outgoing
  ZIPs and rejects transfers above each limit without advancing intake or
  marking the Order ready.
- `throttled_delivery` injects Telegram throttling, verifies no retry before the
  requested delay, keeps failed releases pending, backs off transient failures
  and surfaces exhausted sends to a Manager.
- `backlog_drainage` records workload, resource limits, `peak_update_rate`,
  `checkout_response_latency`, `oldest_pending_job_age`, `queued_file_bytes` and
  `failed_sends`, then adds workers to drain the backlog while checkout stays
  responsive and exactly one poller remains.

Bound transfer admission with `TRANSFER_MAX_CONCURRENCY` (default 2),
`TRANSFER_MAX_IN_FLIGHT_BYTES` (default 64 MiB), `TRANSFER_MIN_FREE_BYTES`
(default 256 MiB) and `TRANSFER_TEMP_ROOT` (temporary staging directory). The
poller keeps the same limits for uploaded and outgoing files and checks
available temporary space before admitting each transfer. A failed send leaves
release pending, honors Telegram `retry_after` delays, backs off transient
failures and surfaces exhausted attempts to the Manager work list.

Add workers when the backlog grows while checkout remains responsive:

```sh
docker compose --env-file deploy/test.env up -d --scale worker=3 worker
```

Scale worker concurrency or worker replicas depending on load, drain the queue
and keep one poller. Record `peak_update_rate`, `checkout_response_latency`,
`oldest_pending_job_age`, `queued_file_bytes` and `failed_sends` before and
after; do not expose raw diagnostics or credentials—keep all evidence redacted.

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

## Coordinated recovery points

The capture timer runs at 00:00 and 12:00 UTC. Capture stops the running poller,
Django, dispatcher and workers while PostgreSQL is dumped and private documents
are copied. Plan for a brief interruption and keep deployment changes and other
writes to PostgreSQL or the private volume outside that window. Capture checks
stored size and SHA-256 against each available database File Reference. It
resumes the stopped services before encryption and transfer. The recovery set
contains the PostgreSQL dump, private documents referenced by available records,
Compose and Caddy inputs, resolved deployment configuration and the deployment
release. Keep that release available for recovery. The environment file and
resolved configuration contain credentials, so use a restricted temporary disk
with enough space for plaintext staging on both hosts.

### Provision the recovery host and keys

1. Use an independent host with Python 3, GnuPG, OpenSSH and a `pg_restore`
   version that can read the deployment's PostgreSQL 17 dump. Create the
   `openscience-recovery` account and give only that account access to the
   encrypted store at `/var/lib/openscience-recovery/store`, including an empty
   `deletions` subdirectory. Install `deploy/backup.py` as a root-owned file at
   `/usr/local/lib/openscience/backup.py`.
2. Have the designated recovery key custodian generate the OpenPGP key and
   record its fingerprint in the restricted operations vault. Escrow the
   private recovery key and any passphrase there, separate from the store and
   repository. Provision only the unattended decryption subkey in
   `/etc/openscience/recovery-keyring` on the recovery host. Restrict that
   keyring to the verifier account and verify that GnuPG can decrypt in batch
   mode after a reboot. Keep the vault copy outside both hosts so recovery can
   proceed if either host is lost.
3. Create `/etc/openscience/backup-client` on the VPS with restrictive
   permissions. Put the exported public recipient key there as `recipient.gpg`
   and create a dedicated SSH upload key. Pin the recovery host key in a local
   `known_hosts` file after checking its fingerprint through an authenticated
   channel. Configure `ssh_config` with the `openscience-recovery` host alias,
   the remote username and absolute paths to `IdentityFile` and
   `UserKnownHostsFile` in the client directory. Install the upload public key
   on the recovery host with this forced-command restriction in the recovery
   account's `authorized_keys` file.

   ```text
   restrict,command="/usr/bin/python3 /usr/local/lib/openscience/backup.py --store /var/lib/openscience-recovery/store --keyring /etc/openscience/recovery-keyring ssh-receive" ssh-ed25519 <upload-public-key>
   ```

4. Start the VPS deployment with the backup overlay and set `DEPLOYMENT_VERSION`
   to the running release in the environment file. Keep both Compose files in
   the flags for subsequent deployment changes. The overlay allows Django to
   record deletion evidence using the upload key and public recipient key.
   The decryption key is kept on the recovery side.

   ```sh
   docker compose --env-file deploy/production.env -f compose.yaml -f deploy/compose.backup.yaml up -d --build
   ```

5. Install `openscience-backup-capture.{service,timer}` and
   `openscience-backup-alert@.service` from `deploy/systemd/` on the VPS. Place
   the checkout at `/opt/openscience` or adapt the installed unit paths. On the
   recovery host install `openscience-backup-freshness.{service,timer}` and the
   alert unit. Reload systemd and enable each host's timer. Start the capture
   service once and confirm a successful check on the recovery host. Route
   journal events tagged `openscience-backup` at `daemon.alert` to the operator
   alert destination and verify delivery from both hosts.

   ```sh
   # VPS
   sudo systemctl daemon-reload
   sudo systemctl enable --now openscience-backup-capture.timer
   sudo systemctl start openscience-backup-capture.service

   # Recovery host
   sudo systemctl daemon-reload
   sudo systemctl enable --now openscience-backup-freshness.timer
   sudo systemctl start openscience-backup-freshness.service
   ```

### Verify and retrieve in isolation

On the recovery host, `status` checks the newest usable point every 30 minutes.
`warning` begins at 20 hours, `stale` begins at 24 hours and `no_usable_point`
means there is no verifiable set. The check exits nonzero in each case. A recovery
point advances only after successful off-host decryption, a file membership and
hash check and a PostgreSQL archive read. If a run fails, check staging space,
service state, network reachability and decryption access, then rerun capture
and confirm `healthy`. Keep the previous verified archives when investigating
missing or corrupt uploads.

For isolated verification, an authorized recovery operator requests the
escrowed private key and passphrase from the operations vault, checks the
fingerprint and imports the key into a new restricted GnuPG home on the
isolated host. Fetch the encrypted set and the independent `deletions`
directory over the authenticated recovery channel. Work on protected scratch
storage with application writes, polling and dispatch disabled.

```sh
umask 077
python3 backup.py --keyring "$ISOLATED_KEYRING" verify "$ENCRYPTED_SET"
python3 backup.py --keyring "$ISOLATED_KEYRING" --store "$RECOVERY_STORE" deletions > deletion-records.json
```

`verify` reports the cutoff and compatible release. The deletion export uses
only the encrypted journal and keyring. Reapply the recovered records before
opening reads or dispatch, including authorized deletion intents recorded
before a database commit whose outcome was uncertain. A journal upload failure
rolls back the live deletion. If receipt of the upload was uncertain, retry the
same action and keep the off-host record for isolated recovery. Retain the
journal for as long as any archived recovery point can contain a deleted file.
