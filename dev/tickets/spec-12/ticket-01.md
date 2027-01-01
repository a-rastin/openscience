# Ticket-01: Deploy the isolated private stack

[Spec-12 · Private deployment, capacity and recovery](../../specs/spec-12.md)

## What to build

Run the shop on a private VPS with Docker Compose. Follow one isolated update from the aiogram poller through Django to a completed background job. See [system design §17](../../system-design.md#17-deployment-and-operations).

## Files that change

- Compose definitions, image build instructions, Caddyfile, runtime settings and deployment guide
- Vitest scenarios under `tests/tdd/`

## Blocked by

Blocked by: None

## Status

Status: ready-for-agent

## Acceptance Criteria

Start with a failing Vitest scenario for an external request reaching the private bot interface on a fresh deployment. Verify one behavior at a time.

- [ ] Start Caddy, Django, one aiogram poller, the outbox dispatcher, Celery workers, PostgreSQL and Valkey from a clean checkout using documented commands. Include aiogram in the poller image.
- [ ] From outside the Compose network, reach the dashboard and its static assets over HTTPS. Verify that private DRF routes, documents, PostgreSQL, Valkey and direct Django ports are inaccessible. Provide no public bot ingress.
- [ ] Verify that the poller authenticates to DRF with a separate credential and has no database credentials or document mount. Reject an invalid DRF credential. Supply secrets outside Git and images, restricting the bot token to Telegram adapters.
- [ ] Use distinct test and production tokens, channels, databases, queues and file storage. Demonstrate isolation with test markers and synthetic credentials without contacting production.
- [ ] Submit work after startup and again after the first dispatch cycle. Observe both jobs reach workers through Valkey and record their outcomes. Recreate containers and verify that a database record and private file retain their original values and checksum.
