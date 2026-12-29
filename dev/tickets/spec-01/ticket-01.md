# Ticket-01: Authenticate the bot and identify the Customer

[Spec-01 · Persian bot access and Order history](../../specs/spec-01.md)

## What to build

Route a Telegram update from one aiogram 3 long poller through the private Django REST Framework (DRF) interface. Resolve the Customer before returning a Persian acknowledgement with no protected data. Keep database credentials and private files with Django and its workers.

## Files that change

- Customer migration, Access module, bot and DRF adapters, isolated PostgreSQL test setup
- Vitest scenarios under `tests/tdd/` and Python tests at the aiogram seam

## Blocked by

Blocked by: None (can start immediately)

## Status

Status: ready-for-agent

## Acceptance Criteria

Follow the [shared request and test rules](../../specs/spec-02.md). Start each behavior with a failing Vitest scenario through private HTTP against isolated PostgreSQL. Supplement with aiogram tests for Telegram behavior.

- [ ] An aiogram test passes the sender’s numeric ID for both a message and a callback, even when the chat or original message identifies someone else.
- [ ] Missing or incorrect bot credentials return 401 before Customer creation. The Telegram token alone cannot authenticate a private request.
- [ ] Two simultaneous first requests and a later retry for the same sender resolve to one durable Customer. A different sender with the same display name resolves to another Customer.
- [ ] A conflicting Customer ID in form data cannot change the resolved identity. Missing or malformed sender identity returns 400 without falling back to form data.
- [ ] Errors include a stable reason and permitted next action. Responses and logs reveal no credentials, raw exceptions or private paths.
