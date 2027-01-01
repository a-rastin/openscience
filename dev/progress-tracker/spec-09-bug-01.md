# Spec-09 / Bug-01: Telegram cannot display the file retrieval button

[Bug-01](../code-review/spec-09/bug-01.md) · [Spec-09](../specs/spec-09.md)

**Status:** fixed

## What changed

- Order detail retrieval actions embedded the 64-character SHA-256 archive reference after the order reference, so the `file:<order>:<archive>` callback exceeded Telegram's 64-byte inline-keyboard `callback_data` limit and risked rejecting the whole message with `BUTTON_DATA_INVALID`. The button now carries `file:<archive.pk>`, a short numeric server-side identifier that leaves the stored document reference unchanged. (`orders/services.py`)
- Added `retrieve_order_archive_by_id`, resolving the archive by primary key together with `order__customer`, so another Customer's callback resolves no document and receives the existing not-found response. The shared delivery implementation is factored behind both the reference and ID entry points, preserving membership checks, version and archive checks, delivery evidence and replay behavior. (`orders/delivery.py`, `access/views.py`)
- Updated the retrieval callback parser to accept only positive ASCII digits as the archive ID, rejecting malformed or oversized identifiers before lookup. (`access/views.py`)
- Added pytest coverage for the retrieval button byte limit, rendered keyboard callback data, owner-only delivery and the full generated keyboard matrix across menu, wallet, top-up, history, order detail, intake and Price Offer screens. (`tests/tdd/spec09-bug01-test01.py`, `tests/tdd/spec09-ticket05-test06.py`)

## Test evidence

- `tests/tdd/spec09-bug01-test01.py` — The retrieval action and rendered callback data stay within 1–64 UTF-8 bytes without the archive reference, the owning Customer receives the archive through the callback, and a foreign Customer gets 404 with no upload.
- `tests/tdd/spec09-bug01-test01.py` — Every generated keyboard across menu, shop, wallet, top-up, paginated history, order detail states, intake steps, consent and Price Offer keeps all callback data within 1–64 UTF-8 bytes.
- `tests/tdd/spec09-ticket05-test06.py` — Retrieval sends the pending archive once and the Order detail button uses the short archive ID within the byte limit.

Targeted run: `python -m pytest -q tests/tdd/spec09-bug01-test01.py tests/tdd/spec09-ticket05-test06.py` passed (8 tests). Full pytest suite: 169 passed and 4 failed (the three `tests/tdd/spec02-ticket06-test07.py` outbox cases and the pre-existing `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). Implementation history: failing tests `afbcfdc`, `dd42eef`; passing fix `dcff5e6`.

## Files and areas touched

- `orders/services.py`: use the short numeric archive ID in the retrieval callback.
- `orders/delivery.py`: factor shared archive delivery and add owner-scoped ID lookup.
- `access/views.py`: parse and resolve the numeric archive callback ID.
- `tests/tdd/spec09-bug01-test01.py`, `tests/tdd/spec09-ticket05-test06.py`: callback byte-limit, owner authorization and keyboard coverage.
- `changelog.md`, `dev/progress-tracker/spec-09-bug-01.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
