---
name: changelog.md
---

# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

## [Unreleased]

### Added
- **[access]** Private DRF update endpoint that authenticates a separate bot credential and resolves a durable `Customer` by Telegram sender ID. (`access/views.py`, `access/authentication.py`, `access/customers.py`, `access/models.py`, `access/migrations/0001_initial.py`)
- **[access]** Public channel membership gate using Telegram `getChatMember` for Customer interactions, with Persian join/fresh-check prompts on 403 and retry prompts on 503 for inconclusive checks. (`access/membership.py`, `access/views.py`, `openscience/settings.py`)
- **[bot]** aiogram 3 long-poller adapter forwarding message and callback sender IDs to the private endpoint and returning a Persian acknowledgement. (`bot/main.py`, `bot/handlers.py`, `bot/backend.py`)
- **[bot]** `/paysupport` command answered directly with configured Telegram and email support contacts without Order or payment details. (`bot/handlers.py`)
- **[test]** Isolated Vitest/PostgreSQL harness and five ticket-01 scenarios covering private requests and aiogram handlers. (`tests/harness/global-setup.ts`, `tests/tdd/`)
- **[test]** Fake Telegram Bot API server in the harness and five ticket-02 scenarios covering membership statuses, uncertainty, `/paysupport`, departure/rejoin, and payment/refund routing. (`tests/harness/global-setup.ts`, `tests/harness/state.ts`, `tests/tdd/`)

### Security
- **[access]** Reject missing, incorrect, and Telegram-only bot credentials with 401 before Customer creation; ignore form identity claims; sanitize errors and logs to exclude credentials, exceptions, and private paths. (`access/authentication.py`, `access/customers.py`, `openscience/exceptions.py`)
- **[access]** Fail closed on inconclusive membership checks and withhold protected data on 403/503; exempt payment evidence and refund request updates from the membership gate so money in motion is not blocked. (`access/membership.py`, `access/views.py`)

### Verified
- `tests/tdd/spec01-ticket01-test01.test.ts`, `tests/tdd/spec01-ticket01-test03.test.ts`, `tests/tdd/spec01-ticket01-test04.test.ts` (Vitest); `tests/tdd/spec01-ticket01-test02.py`, `tests/tdd/spec01-ticket01-test05.py` (pytest)
- `tests/tdd/spec01-ticket02-test01.test.ts`, `tests/tdd/spec01-ticket02-test02.test.ts`, `tests/tdd/spec01-ticket02-test04.test.ts`, `tests/tdd/spec01-ticket02-test05.test.ts` (Vitest); `tests/tdd/spec01-ticket02-test03.py` (pytest)
