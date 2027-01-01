# Deployment

The shop runs on a private VPS with Docker Compose. The stack has one Caddy edge, one Django service, one aiogram poller, one outbox dispatcher, Celery workers, PostgreSQL and Valkey. Only Caddy publishes ports to the host; PostgreSQL, Valkey, Django and the poller stay on the private Compose network.

## Services

| Service | Role | Host ports | Persistent data |
| --- | --- | --- | --- |
| `caddy` | Public HTTPS for the dashboard and `/static/` only | `80`, `443` | `caddy_data`, `caddy_config` |
| `django` | Migrations, dashboard, DRF private interface and static assets | none | `private_documents` |
| `poller` | One aiogram polling process; authenticates to DRF with `BOT_API_TOKEN` | none | none |
| `dispatcher` | Leases due outbox rows and submits their IDs to Celery through Valkey | none | none |
| `worker` | Celery worker processing `outbox.process` jobs | none | `private_documents` |
| `postgres` | PostgreSQL database | none | `postgres_data` |
| `valkey` | Valkey broker for Celery and outbox dispatch | none | none |

There is no public bot ingress and no webhook route. Caddy proxies `/admin`, `/admin/*` and `/static/*` to Django and answers everything else with 404. Keep exactly one poller; do not add replicas.

## Secrets and isolated environments

Copy an example environment file outside Git before starting:

```sh
cp deploy/test.env.example deploy/test.env
chmod 600 deploy/test.env
```

For production, use the same procedure with `deploy/production.env.example` and `deploy/production.env`.

The example files are templates; the copied files are ignored by Git and excluded from Docker images. Never put real tokens, passwords or channel IDs in a committed example file. The deployment secrets must be supplied through the environment file or environment variables, not baked into the image.

Use separate secrets and resources for test and production:

- `OPENSCIENCE_ENV` is `test` or `production` and is recorded as the `openscience.environment` label on every container.
- `COMPOSE_PROJECT_NAME` differs (`openscience-test` and `openscience`), so containers, networks and the `postgres_data` and `private_documents` volumes stay separate.
- Test and production use different `TELEGRAM_BOT_TOKEN`, `BOT_API_TOKEN`, `SECRET_KEY`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, channels, support contacts and `VALKEY_DB`. Test values are synthetic and use `.invalid` hosts so a test deployment never reaches production resources.
- `BOT_API_TOKEN` is the bot-to-DRF credential and must differ from `TELEGRAM_BOT_TOKEN`.
- `TELEGRAM_BOT_TOKEN` is supplied only to the poller, the Django membership adapter and the worker Telegram adapter. Caddy, PostgreSQL, Valkey and the dispatcher receive no Telegram token. The dispatcher also receives no bot-to-DRF credential.
- The poller receives no `DB_*` variables and no private document mount; it talks only to Telegram and Django over the private network.
- `SUPPORT_TELEGRAM_CONTACT` and `SUPPORT_EMAIL` reach the poller for `/paysupport` and Django for preflight verification; they must match the Dashboard Configuration support contacts.
- `PRIVATE_CHANNEL_ACCESS_REVIEW` records the staff review that private channel access is limited to the bot and authorized staff. Fill it before launch readiness can pass.

## First launch procedure

1. Copy the environment file and replace its placeholders. Set distinct non-empty `PUBLIC_CHANNEL_ID` and `PRIVATE_CHANNEL_ID` values, Telegram and bot-to-DRF credentials, and matching support contacts.
2. Add the bot as an administrator of the public channel. Add the bot to the private channel with posting access and limit private channel access to the bot and authorized staff. Have staff review that access and record the review in `PRIVATE_CHANNEL_ACCESS_REVIEW`.
3. Start the stack with the documented Compose commands.
4. Create a named Manager and provision MFA for that Manager:

   ```sh
   docker compose --env-file deploy/test.env exec django python manage.py createsuperuser --username <manager>
   docker compose --env-file deploy/test.env exec django python manage.py manager_mfa --username <manager>
   ```

   Confirm that the named Manager can sign in with the second factor. Preflight will withhold launch readiness until an active named Manager with a usable password and MFA factor exists.
5. Sign in to the dashboard and configure the shop terms, Telegram contact and email address. Keep `SUPPORT_TELEGRAM_CONTACT` and `SUPPORT_EMAIL` aligned with those values so `/paysupport` and the bot support view show the same contacts.
6. Initialize the catalog once:

   ```sh
   docker compose --env-file deploy/test.env exec django python manage.py seed_catalog
   ```

   Verify all six offerings exist with the agreed rates and that the initial master’s thesis proposal (کارشناسی ارشد) Base Price is 700 Stars. Re-running catalog initialization preserves edits and creates no duplicate catalog rows.
7. Run the repeatable preflight check:

   ```sh
   docker compose --env-file deploy/test.env exec django python manage.py preflight
   ```

   Preflight verifies database reachability, non-empty distinct credentials and channel IDs, bot administrator status in the public channel, a successful test document copy in the private channel, the recorded staff review, terms and support contacts, `/paysupport` payment help, named Manager MFA sign-in, catalog initialization and one active receiver. Each failed check prints a corrective action, launch readiness is withheld until every check passes, and the command exits non-zero on failure. Output omits credentials and private content.

## Change a price and redeploy

1. Change a rate through the dashboard, for example set the master’s thesis proposal Base Price from 700 to 710 Stars, and confirm the Manager audit entry.
2. Run `manage.py preflight` and confirm it still passes.
3. Redeploy with `docker compose --env-file deploy/test.env up -d --build` (or `--force-recreate`) without deleting volumes. Keep exactly one poller and replace it without overlap so there is one active receiver. Do not configure a Telegram webhook.
4. Run `manage.py preflight` again. Verify 710 Stars in the dashboard and in a fresh Price Offer, no duplicate catalog rows (all six offerings and the agreed rates remain single rows), and one active receiver.

## Upgrade and rollback

Rehearse upgrades and both rollback paths on the isolated test stack before
production traffic. `deploy/release.py` verifies a restorable recovery point,
refuses non-test projects and unknown compatibility, rolls a compatible release
with one receiver handover, and supports compatible image rollback. An
incompatible rollback pauses polling, outbound work and writes instead of
starting the old image against the migrated schema; restore and reconcile the
verified recovery point before resuming one receiver. Record the release
decision with `deploy/release_decision.py` from launch, load, recovery and
upgrade evidence; it withholds production traffic on any failed check. See the
[upgrade and rollback runbook](OPERATIONS.md#rehearse-upgrades-and-rollback).

## Start the stack

From a clean checkout, after creating the environment file:

```sh
docker compose --env-file deploy/test.env config
docker compose --env-file deploy/test.env up -d --build
docker compose --env-file deploy/test.env ps
```

For production:

```sh
docker compose --env-file deploy/production.env config
docker compose --env-file deploy/production.env up -d --build
docker compose --env-file deploy/production.env ps
```

The Django container applies migrations and serves the dashboard and static assets behind Caddy. Caddy serves the dashboard over HTTPS at `https://${DASHBOARD_HOST}/admin/` and static assets at `https://${DASHBOARD_HOST}/static/`. The private DRF route `/private/v1/updates/` is reachable only inside the Compose network; it is not published on the host and Caddy returns 404 for it.

The poller image is built from the same Dockerfile and installs the runtime dependencies including `aiogram` from `pyproject.toml`.

## Observe one isolated update

Follow the poller, Django, dispatcher and worker logs while exercising one isolated update with synthetic test credentials:

```sh
docker compose --env-file deploy/test.env logs -f poller django dispatcher worker
```

1. Submit an update through the test poller against the Django private interface.
2. Confirm the poller authenticates with `BOT_API_TOKEN` and that an invalid DRF credential is rejected with 401.
3. Confirm the outbox row is created transactionally by Django.
4. Confirm the dispatcher sends the row ID through Valkey to the Celery worker and that the worker records the completed outcome.
5. Submit a second update after the first dispatch cycle and confirm its job also completes through Valkey and the worker records its outcome.

The test harness uses the same separation with synthetic tokens, an isolated test database, an isolated private document root and a controlled Telegram endpoint.

## Persistent data and recreation

PostgreSQL data lives in the named volume `${COMPOSE_PROJECT_NAME}_postgres_data`. Private documents live in `${COMPOSE_PROJECT_NAME}_private_documents`, mounted only into Django and the worker at `/var/lib/openscience/private-documents`. The poller has no document mount.

Recreate containers without deleting the volumes:

```sh
docker compose --env-file deploy/test.env up -d --force-recreate
```

To stop the stack, run `docker compose --env-file deploy/test.env down` without the volume-deletion flag. After recreation, an existing database record and a private file must keep their original values and SHA-256 checksum; verify the file hash and the stored record after the containers return.

## Exercise launch workflows

After `manage.py preflight` passes on the isolated deployment, exercise the
Customer and Manager launch workflows and retain redacted evidence. Set
`DEPLOYMENT_VERSION` (or pass `--version`) so each scenario records the
deployment version and outcome:

```sh
docker compose --env-file deploy/test.env exec django \
  python manage.py launch_workflows --version <deployment version>
```

Launch workflows require `OPENSCIENCE_ENV=test`, a test project, the test bot
and separate test channels. They stop immediately, before creating any
Customer, Order or Telegram call, if production resources are selected.

The command runs these checks one at a time:

- `mixed_decline_refund` declines an Order with a 425-Star Deposit funded by
  100 restricted Wallet credits and 325 Stars, and verifies the original
  credit scope is restored and one completed 325-Star external refund ran.
- `paid_delivery_membership` verifies that readiness alone releases no ZIP,
  settles Final Payment, removes public-channel membership before release to
  verify blocked access and no delivery timestamp, then rejoins and verifies
  the owning Customer receives the correct ZIP and the first successful send
  starts the free Revision month.
- `free_revision_delivery` submits a timely free Revision, confirms it as the
  Manager with a deadline 96 hours after confirmation, and delivers revised
  files under the same Order without another Final Payment.

Each scenario prints `PASS` or `FAIL`, its `deployment_version`, outcome and
redacted evidence. Use `--evidence <path>` to write the same redacted output
to a file. Evidence never contains tokens, personal details or document
contents. When a check fails, record the failure and corrective action, fix
the cause, and rerun only the affected check:

```sh
docker compose --env-file deploy/test.env exec django \
  python manage.py launch_workflows --check paid_delivery_membership
```

See [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md) for the full checklist.

## Load scenarios, capacity and worker scaling

Run repeatable load scenarios against the isolated test deployment and retain
redacted evidence:

```sh
docker compose --env-file deploy/test.env exec django \
  python manage.py deployment_load --scenario backlog_drainage --workers 3 \
  --version <deployment version> --evidence load-evidence.txt
```

`deployment_load` refuses production resources. It runs `slow_upload_checkout`,
`transfer_capacity`, `transfer_limits`, `throttled_delivery` and
`backlog_drainage` (or select one with `--scenario`). Transfer admission checks
temporary disk space and bounds concurrency and in-flight bytes using
`TRANSFER_MAX_CONCURRENCY`, `TRANSFER_MAX_IN_FLIGHT_BYTES`,
`TRANSFER_MIN_FREE_BYTES` and `TRANSFER_TEMP_ROOT`.

When queues grow under backlog, scale worker concurrency or worker replicas
with `docker compose --env-file deploy/test.env up -d --scale worker=3 worker`,
demonstrate queue drainage while checkout stays responsive, and keep exactly
one poller. Record `peak_update_rate`, `checkout_response_latency`,
`oldest_pending_job_age`, `queued_file_bytes` and `failed_sends`. Throttled
Telegram sends honor `retry_after`, failed releases stay pending, and exhausted
sends remain visible to a Manager. See [OPERATIONS.md](OPERATIONS.md) for the
scenario list, limits and measurement windows.

## Health checks, metrics and troubleshooting

Run the private health check from the Django service or open
`/admin/operations/health/` as an authenticated Manager:

```sh
docker compose --env-file deploy/test.env exec django python manage.py deployment_health
docker compose --env-file deploy/test.env exec django python manage.py deployment_drill
```

`DEPLOYMENT_CHECK_INTERVAL_SECONDS` defaults to 60 seconds. The check
distinguishes an idle poller with successful empty polls from a stalled run,
detects PostgreSQL, dispatch and worker failures, and warns when temporary disk
or persistent volume capacity is low. Measurements include `peak_update_rate`
(updates/min), checkout response latency (ms), `oldest_pending_job_age`
(seconds), queued file bytes, daily storage growth (bytes/day) and
`failed_sends`. Add workers when queues grow while keeping one poller, and keep
diagnostics private and redacted. See [OPERATIONS.md](OPERATIONS.md) for every
failure response, measurement window, storage threshold and the failure drill
scenarios.

## Verification checklist

- All seven services are running; only Caddy has published ports.
- The dashboard and static assets load over HTTPS.
- `/private/v1/updates/`, private document paths, PostgreSQL and Valkey are unreachable from outside the Compose network.
- The poller has no database credentials and no document mount.
- An invalid DRF credential is rejected.
- Test and production environment files use distinct tokens, channels, databases, queues and storage names.
- `python manage.py preflight` reports `Launch readiness: ready` with no failed checks before enabling production traffic.
- `python manage.py deployment_health` reports healthy checks and redacted metrics, and `deployment_drill` passes all scenarios.
- A database record and private file keep their values and checksum across container recreation.
