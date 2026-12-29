---
name: changelog.md
---

# Changelog

All notable changes to this project are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) · Versioning: [SemVer](https://semver.org/)

## [Unreleased]

### Added
- **[access]** Private DRF update endpoint that authenticates a separate bot credential and resolves a durable `Customer` by Telegram sender ID. (`access/views.py`, `access/authentication.py`, `access/customers.py`, `access/models.py`, `access/migrations/0001_initial.py`)
- **[bot]** aiogram 3 long-poller adapter forwarding message and callback sender IDs to the private endpoint and returning a Persian acknowledgement. (`bot/main.py`, `bot/handlers.py`, `bot/backend.py`)
- **[test]** Isolated Vitest/PostgreSQL harness and five ticket-01 scenarios covering private requests and aiogram handlers. (`tests/harness/global-setup.ts`, `tests/tdd/`)

### Security
- **[access]** Reject missing, incorrect, and Telegram-only bot credentials with 401 before Customer creation; ignore form identity claims; sanitize errors and logs to exclude credentials, exceptions, and private paths. (`access/authentication.py`, `access/customers.py`, `openscience/exceptions.py`)

### Verified
- `tests/tdd/spec01-ticket01-test01.test.ts`, `tests/tdd/spec01-ticket01-test03.test.ts`, `tests/tdd/spec01-ticket01-test04.test.ts` (Vitest); `tests/tdd/spec01-ticket01-test02.py`, `tests/tdd/spec01-ticket01-test05.py` (pytest)
