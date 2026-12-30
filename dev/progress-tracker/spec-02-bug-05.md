# Spec-02 / Bug-05: Permanent Telegram errors can stall polling

[Bug-05](../code-review/spec-02/bug-05.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- Permanent Telegram delivery errors now complete the update and log a safe `permanent_telegram_delivery_failure` record for operational review instead of retrying forever and holding the offset. (`bot/poller.py`)
- Bot handlers wrap Telegram response delivery in `DeliveryError`, and transient delivery failures retry only the response while business handling is not repeated. (`bot/handlers.py`, `bot/poller.py`)
- Update retries and polling failures use bounded exponential backoff honoring Telegram `retry_after`, and `get_updates()` transport failures no longer terminate `run_forever()`. (`bot/poller.py`)
- Added bug-05 scenarios covering permanent delivery errors, transient response-only retry, bounded backoff, and polling transport recovery, and indexed them in the TDD test list. (`tests/tdd/spec02-bug05-test01.py`, `tests/tdd/spec02-bug05-test02.py`, `tests/tdd/spec02-bug05-test03.py`, `tests/tdd/spec02-bug05-test04.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug05-test01.py` — A permanent Telegram delivery error completes the update, advances the offset, and records a review log.
- `tests/tdd/spec02-bug05-test02.py` — A transient delivery failure retries response delivery without repeating business handling.
- `tests/tdd/spec02-bug05-test03.py` — Transient update failures back off exponentially up to a cap.
- `tests/tdd/spec02-bug05-test04.py` — A polling transport failure keeps `run_forever()` alive and recovers.

Verified: targeted pytest `4 passed`; full pytest suite `33 passed`. Implementation history has failing-test and passing-implementation commits.

## Files and areas touched

- `bot/handlers.py`: `DeliveryError` wrapper around Telegram response delivery so retries can resend only the response.
- `bot/poller.py`: permanent/transient error classification, pending response retry, exponential backoff, polling failure recovery, and safe operational logging.
- `tests/tdd/`: bug-05 scenarios and index entries.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-05.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
