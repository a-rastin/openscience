# Spec-01 / Ticket-01: Authenticate the bot and identify the Customer

[Ticket-01](../tickets/spec-01/ticket-01.md) · [Spec-01](../specs/spec-01.md)

**Status:** implemented

## What changed

- Added the `Customer` model keyed by unique `telegram_id` with an initial migration. (`access/models.py`, `access/migrations/0001_initial.py`)
- Added the private DRF endpoint `POST /private/v1/updates/` with Bearer bot authentication separate from the Telegram token, numeric sender-identity parsing from `X-Telegram-Sender-Id`, concurrency-safe `get_or_create` Customer resolution, and a Persian acknowledgement that returns no protected data. (`access/authentication.py`, `access/customers.py`, `access/views.py`, `openscience/urls.py`)
- Added stable sanitized error handling: 401 for missing, invalid, or Telegram-only credentials; 400 for missing or malformed sender identity or request body; 503 for temporary failures, without credentials, exceptions, or private paths in responses or logs. (`access/authentication.py`, `access/customers.py`, `openscience/exceptions.py`)
- Added the aiogram 3 long-poller adapter with message and callback handlers that pass the sender's numeric ID to the private HTTP backend and display the Persian acknowledgement. (`bot/main.py`, `bot/handlers.py`, `bot/backend.py`)
- Added an isolated PostgreSQL/Postgres 17 Vitest harness that migrates and runs Django with per-run credentials and a temporary log, plus Vitest configuration and Python project configuration. (`tests/harness/global-setup.ts`, `tests/harness/state.ts`, `vitest.config.ts`, `package.json`, `pyproject.toml`)

## Test evidence

- `tests/tdd/spec01-ticket01-test01.test.ts` — authenticated private update resolves a Customer and returns a Persian acknowledgement.
- `tests/tdd/spec01-ticket01-test03.test.ts` — missing, incorrect, and Telegram-only credentials return 401 before Customer creation and do not leak secrets or paths.
- `tests/tdd/spec01-ticket01-test04.test.ts` — concurrent first requests and retries resolve to one Customer, form identity claims are ignored, and malformed sender identity returns 400.
- `tests/tdd/spec01-ticket01-test02.py` — aiogram message and callback handlers pass the sender's numeric ID even when another user or chat is present.
- `tests/tdd/spec01-ticket01-test05.py` — malformed requests and unexpected failures return stable sanitized errors and logs.

All five scenarios are listed in `tests/tdd/index.md`. Implementation history has a failing-test commit followed by a passing implementation commit for each scenario.

## Files and areas touched

- `access/`: Customer migration/model, bot credential authentication, sender identity/Customer resolution, private update view.
- `openscience/`: Django settings, private URL route, sanitized exception handler.
- `bot/`: aiogram router, handlers, private HTTP backend.
- `tests/harness/`, `tests/tdd/`, `vitest.config.ts`, `package.json`, `pyproject.toml`: isolated Vitest/PostgreSQL harness and ticket-01 tests.

## Follow-ups (later tickets)

- Public channel membership and owner checks before serving views or actions.
- Persian navigation, help, and Order history surfaces.
- Update persistence, replay/stale-version protection, and background work (`spec-02`).
