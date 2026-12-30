# Spec-02 / Ticket-04: Standardize private HTTP failures

[Ticket-04](../tickets/spec-02/ticket-04.md) · [Spec-02](../specs/spec-02.md)

**Status:** implemented

## What changed

- Rejected non-object JSON request bodies on the private update endpoint with 400 `invalid_request_body` / `submit_valid_json_body`, while every private failure class returns a stable reason and allowed next action (400 invalid input, 401 missing or invalid bot credentials, 403 membership/private-chat denial, 404 inaccessible Order, 409 conflicts, and 503 temporary failures). (`access/views.py`, `openscience/exceptions.py`)
- Preserved indistinguishable 404 `order_not_found` / `return_to_main_menu` responses for unknown and foreign Order references, and returned 409 `order_version_conflict` on stale authorized edits with the latest Order title and version without overwriting it. (`access/views.py`)
- Mapped every private HTTP failure reason to a stable safe Persian prompt in the aiogram renderer, including a stale-edit prompt showing the latest Order title and Persian-digit version with a button to review that Order detail, and a `retry_key_conflict` prompt offering return to the main menu. (`bot/handlers.py`)
- Stopped storing temporary 5xx update results as completed: inbox rows remain pending without a stored result and responses carry `X-Telegram-Update-Status: failed`, so timeout after commit and pre-commit temporary failure retry with the original `Idempotency-Key` and input and change the Order once. (`access/inbox.py`)
- Defaulted headerless 5xx bot HTTP responses to update status `failed` (and other headerless responses to `completed`), so the poller retries temporary server failures with the original key and body. (`bot/backend.py`)
- Kept injected exception tokens, payment secrets, private paths, exception text and tracebacks out of private HTTP responses and logs, and made bot error rendering ignore backend-supplied `message` text in favor of known safe Persian messages. (`bot/handlers.py`, `openscience/exceptions.py`)
- Recorded rationale for pending retries of temporary 5xx results and rendering only known error reasons and whitelisted fields. (`dev/why/updates.md`, `dev/why/access.md`, `dev/why/index.md`)

## Test evidence

- `tests/tdd/spec02-ticket04-test01.test.ts` — Malformed non-object JSON, missing authentication, denied membership, missing Order, stale edit and temporary membership failure each return their specific stable reason and allowed next action without overwriting the stale edit.
- `tests/tdd/spec02-ticket04-test02.test.ts` — Unknown and foreign Order references return identical 404 bodies without exposing the reference, title or version, while a stale authorized edit returns 409 with the latest version and no write.
- `tests/tdd/spec02-ticket04-test03.py` — A stale edit produces a Persian prompt containing the latest title and Persian-digit version with an `order:<reference>` button, and pressing it requests the latest Order detail.
- `tests/tdd/spec02-ticket04-test04.test.ts` — A dropped response after commit and a temporary 503 before commit both retry with the original key and input, leaving failed inbox rows pending, returning `failed` until completion, and changing each Order once.
- `tests/tdd/spec02-ticket04-test05.py` — The bot poller retries timeout after commit and pre-commit 503 with the same `Idempotency-Key` and request body, committing each edit once.
- `tests/tdd/spec02-ticket04-test06.test.ts` — An injected database exception containing the bot token, Telegram token, payment secret and private path returns only 503 `temporary_failure` / `retry_with_same_request`, leaves the inbox row pending and the Order unchanged, and leaks none of the values or traceback into responses or logs.
- `tests/tdd/spec02-ticket04-test07.py` — Each private HTTP failure reason renders its stable safe Persian prompt and permitted recovery control without exposing reason or action codes.
- `tests/tdd/spec02-ticket04-test08.py` — A backend error payload carrying injected tokens, payment secret, private path, exception text and traceback renders only the safe Persian temporary-failure prompt and safe retry control.

All eight scenarios are listed in `tests/tdd/index.md`. Implementation history has failing-test and passing-implementation commits for each behavior. Full suite verification: 49 Vitest files passed and 21 pytest tests passed.

## Files and areas touched

- `access/views.py`, `access/inbox.py`: non-object body rejection, stable failure payloads, and pending failed responses for temporary 5xx update results.
- `bot/backend.py`: headerless 5xx defaults to `failed`.
- `bot/handlers.py`: complete Persian failure prompt mapping, stale-edit prompt with latest title/version review control, `retry_key_conflict` main-menu action, and ignoring backend message text on errors.
- `tests/tdd/`: eight ticket-04 scenarios and index entries.
- `dev/why/`: temporary 5xx pending retry and safe error prompt rationale entries plus index update.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-ticket-04.md`: changelog entries and ticket progress record.

## Follow-ups (later tickets)

- Populate and dispatch committed notification, mirror, release and refund work with unique effect keys, leases and recovery as later Spec-02 tickets land.
- Keep ambiguous financial outcomes for reconciliation when refund and settlement workflows move beyond evidence recording.
