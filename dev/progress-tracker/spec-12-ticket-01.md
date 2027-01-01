# Spec-12 / Ticket-01: Deploy the isolated private stack

[Ticket-01](../tickets/spec-12/ticket-01.md) · [Spec-12](../specs/spec-12.md)

**Status:** implemented

## What changed

- Docker Compose defines seven services — `caddy`, `django`, `poller`, `dispatcher`, `worker`, `postgres` and `valkey` — with only Caddy publishing host ports `80` and `443`. Django applies migrations and serves the dashboard, static assets and private DRF interface on the internal network; the dispatcher leases due outbox work and submits row IDs through Valkey; Django and the worker share the private document volume. (`compose.yaml`, `Dockerfile`)
- Caddy proxies only `/admin`, `/admin/*` and `/static/*` to Django over public HTTPS and answers every other path with 404, so the private bot interface and document paths are unreachable from outside the Compose network. (`Caddyfile`, `openscience/urls.py`, `openscience/settings.py`)
- The poller image installs `aiogram` from runtime dependencies and runs `python -m bot.main`; it receives `TELEGRAM_BOT_TOKEN`, `BOT_API_TOKEN` and `BOT_API_BASE_URL` only, with no database credentials, Valkey access or private document mount. `BOT_API_TOKEN` remains separate from `TELEGRAM_BOT_TOKEN`, and settings allow the tokens to be unset until supplied by the environment. (`Dockerfile`, `pyproject.toml`, `uv.lock`, `compose.yaml`, `openscience/settings.py`)
- Separate test and production environment templates keep distinct project names, tokens, channels, databases, queues and storage, mark test hosts and contacts with `.invalid`, and carry `OPENSCIENCE_ENV` as a container label. Copied environment files are ignored by Git and excluded from Docker build context. (`deploy/test.env.example`, `deploy/production.env.example`, `.gitignore`, `.dockerignore`)
- The Celery worker bootstraps `DJANGO_SETTINGS_MODULE` and Django before importing the outbox task so `celery -A outbox.tasks worker` registers `outbox.process` against the configured Valkey broker. Django serves static assets at `/static/` behind Caddy, and the deployment guide documents startup, one isolated update, recreation without deleting the `postgres_data` and `private_documents` volumes, and the verification checklist. (`outbox/tasks.py`, `openscience/urls.py`, `openscience/settings.py`, `DEPLOYMENT.md`)

## Test evidence

| Scenario | Verified behavior | Test → implementation |
| --- | --- | --- |
| [Dashboard-only fresh deployment](../../tests/tdd/spec12-ticket01-test01.test.ts), [`test01.py`](../../tests/tdd/spec12-ticket01-test01.py) | Caddy exposes only the dashboard and static assets over HTTPS, returns 404 for the private bot interface, and static assets load while an unauthenticated private request returns 401. | `7015f2b` → `e597cd7` |
| [Full stack and poller isolation](../../tests/tdd/spec12-ticket01-test02.test.ts), [`test02.py`](../../tests/tdd/spec12-ticket01-test02.py) | All seven services start with one poller and no replicas, the poller image includes `aiogram` and only its own credentials, other services receive no bot-to-DRF credential or Telegram token, and an invalid DRF credential is rejected. | `56c646a` → `b364b06` |
| [Isolated test and production configuration](../../tests/tdd/spec12-ticket01-test03.test.ts), [`test03.py`](../../tests/tdd/spec12-ticket01-test03.py) | Test and production templates differ in project name, secrets, channels, databases and queues, test values use synthetic `.invalid` markers, environment labels and project-scoped volumes are defined, and environment files stay out of Git and images. | `153a5a7` → `fe0bcd4` |
| [Worker dispatch cycle and retained state](../../tests/tdd/spec12-ticket01-test04.test.ts), [`test04.py`](../../tests/tdd/spec12-ticket01-test04.py) | A Celery worker bootstraps Django and registers `outbox.process` for Valkey; two outbox jobs submitted after startup and after the first dispatch both complete through the queue, and a server recreation retains the database record and private file bytes with the same checksum. | `e673adb` → `f7e0b4f` |
| [Deployment commands and persistent volumes](../../tests/tdd/spec12-ticket01-test05.test.ts), [`test05.py`](../../tests/tdd/spec12-ticket01-test05.py) | Documented compose commands start the stack, every required variable is present in both environment templates, PostgreSQL and private documents use named volumes mounted only where needed, and recreation guidance keeps the volumes. | `39155b9` → `1878c73` |

- `pytest -q tests/tdd/spec12-ticket01-test0{1,2,3,4,5}.py` passed (5 tests).
- `python manage.py check --settings=openscience.test_settings` passed with no issues.
- `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no migration drift.
- The PostgreSQL Vitest scenarios could not run because Docker is unavailable in this environment.
