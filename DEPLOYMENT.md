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

## Verification checklist

- All seven services are running; only Caddy has published ports.
- The dashboard and static assets load over HTTPS.
- `/private/v1/updates/`, private document paths, PostgreSQL and Valkey are unreachable from outside the Compose network.
- The poller has no database credentials and no document mount.
- An invalid DRF credential is rejected.
- Test and production environment files use distinct tokens, channels, databases, queues and storage names.
- A database record and private file keep their values and checksum across container recreation.
