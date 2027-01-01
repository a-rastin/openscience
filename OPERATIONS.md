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

### Restore business records and review exceptions

Use a dedicated recovery host with Kiri, GnuPG, Python and PostgreSQL 17 or newer
client tools. Bring a local PostgreSQL 17 image and a trusted OpenScience image
with the restore command and the schema of the release reported by `verify`.
Label the application image with `openscience.release` set to that release. The restore command checks the
label and runs the validated image by ID. Fetch the complete encrypted deletion
journal, including records received after the selected cutoff. Keep an empty
`deletions` directory only when the recovery host confirms that the journal has
no entries.

Use protected scratch storage for the workspace and temporary files. Choose an
active Manager account present in the restored database. If a private archive
or an authorized channel mirror provides candidate copies, stage them under the
optional copies directory using the path relative to the original private
document root. Supply that directory with `--copies`. Collect copies outside
the recovery environment and transfer them privately.

```sh
umask 077
kiri build --label "openscience.release=$RELEASE" --tag "$RECOVERY_IMAGE" .
TMPDIR="$RECOVERY_SCRATCH" python3 deploy/restore.py \
  --archive "$ENCRYPTED_SET" --store "$RECOVERY_STORE" \
  --keyring "$ISOLATED_KEYRING" --image "$RECOVERY_IMAGE" \
  --actor "$RECOVERY_MANAGER" --workspace "$RESTORE_WORKSPACE"
```

Choose a workspace path that does not exist. The command verifies the encrypted
set, restores configuration as private files under `config/`, creates fresh
PostgreSQL and private document storage, and runs one validation command. The
recovered configuration contains sensitive deployment values. Keep it restricted
and use it as reference material. Both containers have networking disabled and
PostgreSQL uses a dedicated Unix socket. The dashboard, Customer interface,
poller, dispatcher and workers stay off. The isolated database defaults to
read-only transactions after validation.

Review `recovery-evidence.json` as the named Manager. It records the compatible
release, cutoff, elapsed time, Manager and audit record IDs, checks and repairs.
Follow each exception using the recorded internal ID. Use the database container
name in `isolation.json` for local review.

```sh
kiri exec "$RECOVERY_DATABASE" psql -X -U restore -d restore \
  -c 'SHOW transaction_read_only'
```

- For deletion exceptions, check the restored cleanup tasks against the
  complete journal. A pending or unresolved channel task requires independent
  confirmation before anyone records the copy as removed. For an unmatched
  entry, its position refers to the sorted journal export from `backup.py
  deletions`. Keep affected files unavailable during review.
- For missing or mismatched bytes, look for another authorized copy and rerun
  into a fresh workspace with the complete journal. The recorded checksum
  governs which bytes can be restored. Leave unrecoverable files unavailable.
- For Quote or Wallet exceptions, compare the identified records with
  independent obligation, grant, allocation and audit evidence. Record the
  discrepancy for payment reconciliation.
- For a command failure, preserve private diagnostic material and inspect the
  isolated PostgreSQL container before retrying in a fresh workspace. A
  completed restore with exceptions reports `manager_review_required`. A
  completed restore without exceptions reports `payment_reconciliation_required`.

Keep the database, documents and recovery evidence isolated for the payment
reconciliation procedure. Carry the selected cutoff forward and keep ordinary
traffic and outbound work paused.

### Reconcile Telegram Stars before reopening traffic

Keep the old deployment stopped, including its poller, dispatcher, workers and
dashboard. Keep the recovered PostgreSQL container on its private socket, with
no published ports. Review the restore report before proceeding. Correct Quote
or Wallet discrepancies and verify authorized deletions. Keep documents with
unresolved gaps unavailable.

Use the cutoff and socket volume from the recovery workspace. Use the trusted
application image for the restored schema with the recovery commands installed.
Export `TELEGRAM_BOT_TOKEN` privately and set `TELEGRAM_BOT_USERNAME` to the
production bot recorded in the recovered configuration. Give network access
only to the one-off application container. It queries the bot identity and
Stars history without starting a poller or sending Telegram messages or
refunds. PostgreSQL keeps its read-only default. The command grants write
access to its own reconciliation transaction. [Telegram Stars transaction history](https://core.telegram.org/bots/api#getstartransactions)

```sh
umask 077
kiri run --rm --pull=never --no-healthcheck \
  --mount "type=volume,source=$RECOVERY_SOCKET_VOLUME,target=/var/run/postgresql" \
  --env OPENSCIENCE_ENV=restore --env SECRET_KEY=isolated-recovery \
  --env TELEGRAM_BOT_TOKEN --env TELEGRAM_BOT_USERNAME \
  --env TELEGRAM_API_BASE_URL=https://api.telegram.org \
  --env DB_NAME=restore --env DB_USER=restore --env DB_PASSWORD= \
  --env DB_HOST=/var/run/postgresql --env DB_PORT=5432 \
  --entrypoint /app/.venv/bin/python "$RECOVERY_IMAGE" \
  /app/manage.py reconcile_recovery --actor "$RECOVERY_MANAGER" \
  --cutoff "$RECOVERY_CUTOFF" > "$RESTORE_WORKSPACE/payment-recovery.json"
```

A successful report has `history_complete: true`. If the command reports
unresolved history, keep traffic paused and rerun after correcting the read
failure or the bot credentials. The audit action ID identifies the failed
review. Review quarantined payment cases and held refund portions through their
internal IDs in the report. Keep the affected Customers' payments held while a
Manager verifies the evidence and corrects the restored records. Rerun
reconciliation after obtaining new evidence. A confirmed refund updates the
existing external portion. An inconclusive refund stays out of automatic retry.
Use Telegram's history and the original obligation and receipt to verify
external effects before deciding whether to retry.

### Rebuild work and resume one poller

On the recovery deployment, use a new Compose project name and fresh database,
document and broker storage. Keep the dashboard and poller stopped. Prepare the
compatible application image and deployment configuration before promotion.
Start only PostgreSQL and Valkey and confirm that the configured Valkey database
is empty. Do not import queue state from the old deployment.

```sh
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" up -d --wait postgres valkey
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" exec -T valkey \
  valkey-cli -n "$RECOVERY_VALKEY_DB" DBSIZE
```

Copy the reconciled database and verified private documents into the fresh
deployment. These commands assume Bash and the database user configured in the
new PostgreSQL container.

```sh
set -o pipefail
kiri exec "$RECOVERY_DATABASE" pg_dump -Fc -U restore -d restore |
  kiri compose --env-file "$RECOVERY_DEPLOY_ENV" exec -T postgres sh -ec \
    'pg_restore --exit-on-error --single-transaction --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
tar -C "$RESTORE_WORKSPACE/documents" -cf - . |
  kiri compose --env-file "$RECOVERY_DEPLOY_ENV" run --rm -T --no-deps \
    --entrypoint tar django -xf - -C /var/lib/openscience/private-documents
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" run --rm -T --no-deps django \
  python manage.py replay_recovery --actor "$RECOVERY_MANAGER" --cutoff "$RECOVERY_CUTOFF"
```

The replay command requires the latest Stars review for that recovery point to
be complete. It processes pending updates in order and leases due Outbox work
into the new broker. Review `inbox_retry` and `inbox_remaining`. Rerun by the
same cutoff for further batches or after a temporary failure. Workers recheck
current records and access before acting. Held refunds remain excluded and
expired leases become eligible through ordinary dispatch.

Start the backend, dispatcher and workers. Once they are healthy, confirm the
previous deployment still has no poller for this bot. Start one poller and then
reopen the dashboard.

```sh
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" up -d --wait django dispatcher worker
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" up -d --no-deps --scale poller=1 poller
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" ps --status running --services poller
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" up -d --wait caddy
kiri compose --env-file "$RECOVERY_DEPLOY_ENV" exec django python manage.py deployment_health
```

Expect one running poller. Check poller progress, retry age, exhausted work and
the held cases in the Manager dashboard. Verify an unaffected Order progresses
and that a replayed update and work item leave the receipt, refund and Referral
Reward counts unchanged. Record the recovery cutoff, elapsed time, measurable
data loss and remaining exceptions in the drill evidence. If an unexpected
financial effect or invalid recovery state appears, pause traffic and outbound
work, retain the audit and database evidence, and investigate before attempting
another cutover.

### Rehearse a timed disaster recovery

Use disposable data, storage and Telegram credentials for the rehearsal. The
automated fixture uses PostgreSQL 17, Valkey, an encrypted off-host store adapter
and a loopback Telegram adapter. It needs Kiri, GnuPG, PostgreSQL client tools,
the project's Python environment and the installed Vitest dependencies. Have
`postgres:17` and `valkey/valkey:8-alpine` available locally.

```bash
set -o pipefail
git archive HEAD | kiri build --label openscience.release=test-release \
  --tag openscience-recovery-drill:local -
drill_evidence_dir=$(mktemp -d)
OPENSCIENCE_TEST_OCI=kiri RESTORE_FIXTURE_IMAGE=openscience-recovery-drill:local \
  RECOVERY_DRILL_EVIDENCE="$drill_evidence_dir/evidence.json" \
  npm test -- tests/tdd/spec12-ticket09-test0{1,2,3,4,5}.test.ts
```

1. Keep the expected file hash, Quote splits, Wallet totals and record
   inventory outside the source environment. Capture the coordinated backup
   and confirm the off-host receiver can verify it. Exercise the freshness
   check at 20 and 24 hours. Confirm both exit nonzero, check the alert route,
   then capture again and verify the new cutoff reports healthy. On the
   isolated recovery host, confirm your operator alert destination receives
   the freshness failure.
2. After the latest verified cutoff, delete one document and settle the new
   Stars charge. Include a completed refund and a separate refund whose outcome
   cannot be verified. Simulate VPS loss by removing the disposable source
   database and documents. Record incident time, cutoff and restore start.
3. Restore from the encrypted off-host set with the separately held key. Drop
   a different file from the unpacked working copy before validation. Confirm
   ordinary writes, polling and outbound work stay paused. Check the
   deletion, intact file hash, unavailable gap, Quote splits and Wallet totals.
   Keep the gap flagged for Manager review while looking for a verified copy.
4. Reconcile the new charge and repeat the review to check idempotency. Confirm
   the uncertain refund remains held. Rebuild pending work into an empty broker,
   resume one receiver, and observe a throttled retry through completion.
   Retrieve the intact paid Order as its owning member, repeat the request as
   another member and request the deleted document. Check that only the owner
   receives the intact bytes and neither refund sends again.
5. Record verified resumption after these checks. Compare cutoff age at the
   incident and incident-to-resumption outage separately against 86,400
   seconds. Count business records missing from the independent inventory and
   files still unavailable after reconciliation. Exclude the authorized
   deletion from involuntary loss. Record each failure, corrective action and
   rerun result before launch.

Retain the redacted JSON evidence and launch decision. Keep raw restore,
database and Telegram evidence in restricted storage. The repository records
the measured fixture run separately. [Recovery drill evidence](dev/recovery-drill-evidence.md)

### Rehearse upgrades and rollback

Rehearse releases only on an isolated `openscience-test` deployment with
`OPENSCIENCE_ENV=test`, disposable volumes and separate test credentials.
`deploy/release.py` refuses any other Compose project or container environment
before migration, rollout or pausing services. Label the previous and candidate
images with distinct `openscience.release` labels, keep the previous image
available, and verify a recovery point captured from the running release.

Upgrade with a verified recovery point and compatible schema:

```sh
python deploy/release.py upgrade \
  --env-file deploy/test.env \
  --current "$CURRENT_IMAGE" --candidate "$CANDIDATE_IMAGE" \
  --archive "$RECOVERY_POINT" --keyring "$RECOVERY_KEYRING" \
  --migration-compatibility compatible
```

The JSON report records `current`, `candidate`, `recovery_point`,
`migration_compatibility`, `environment` and the outcome. A missing, corrupt or
stale recovery point or unknown compatibility blocks before migration with
`outcome: blocked` and `failed_checks`. A compatible upgrade applies
migrations, rolls workers, Django and the dispatcher, stops the old poller and
waits until no old poller runs before starting one replacement. Observe the
receiver activity and verify an update spanning the handover is handled once,
database reachability, polling progress, worker completion, storage capacity
and preserved Manager pricing, and that queued financial work completes once.

Rollback to the previous image only with a compatible schema:

```sh
python deploy/release.py rollback \
  --env-file deploy/test.env \
  --current "$CURRENT_IMAGE" --candidate "$CANDIDATE_IMAGE" \
  --archive "$RECOVERY_POINT" --keyring "$RECOVERY_KEYRING" \
  --rollback-compatibility compatible
```

A compatible rollback keeps the migrated schema, replaces the application
images and poller without overlap, and reports `outcome: rolled_back` and
`rollback_compatibility: compatible`. Repeat the health, Order, pricing and
queued-work checks and confirm no financial effect was repeated.

An incompatible rollback must never start the old image against the migrated
schema:

```sh
python deploy/release.py rollback \
  --env-file deploy/test.env \
  --current "$CURRENT_IMAGE" --candidate "$CANDIDATE_IMAGE" \
  --archive "$RECOVERY_POINT" --keyring "$RECOVERY_KEYRING" \
  --rollback-compatibility incompatible
```

The command verifies isolation, stops the poller, dispatcher, workers and
Django to pause polling, outbound work and writes, and reports
`outcome: blocked`, `failed_checks: ["rollback_compatibility"]` and
`paused: true`. Keep the application paused, restore the verified recovery
point in isolation using the procedure above, run `reconcile_recovery` and
`replay_recovery` for that cutoff, and then start one receiver on the previous
image against the restored schema. Verify health and Order checks before
reopening traffic; the incompatible schema must be gone before the old image
runs.

Record the release decision from the captured launch, load, recovery and
upgrade evidence before enabling production traffic:

```sh
python deploy/release_decision.py \
  --launch launch-evidence.txt --load load-evidence.txt \
  --recovery recovery-evidence.json \
  --upgrade upgrade.json --upgrade compatible-rollback.json \
  --upgrade incompatible-rollback.json
```

Evidence files may be repeated to merge selective reruns. The command requires
all three launch workflows, all five load scenarios, a passed recovery drill,
an isolated compatible upgrade with a verified recovery point, a compatible
rollback, and an incompatible rollback blocked with its services paused. It
redacts output and reports `decision: ready` and `production_traffic: true` only
when every check passes; otherwise it exits 1 with `production_traffic: false`
and lists every missing or failed check in `failed_checks`. Do not enable
production traffic while any check remains in `failed_checks`. See the
[release rehearsal evidence](dev/release-rehearsal-evidence.md) for the recorded
fixture results and open launch checks.
