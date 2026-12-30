# Spec-02 / Bug-02: Customer update ordering is not guaranteed

[Bug-02](../code-review/spec-02/bug-02.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- The poller now serializes update processing per Telegram sender with a per-Customer `asyncio.Lock`, so a later update for the same Customer waits for earlier updates instead of racing ahead to PostgreSQL. (`bot/poller.py`)
- Different Customers still process concurrently, pre-checkout queries remain independent, and updates without a sender fall back to direct processing. (`bot/poller.py`)
- Added a bug-02 scenario covering same-Customer submission ordering while another Customer proceeds concurrently, and indexed it in the TDD test list. (`tests/tdd/spec02-bug02-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog section. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug02-test01.py` — Same-customer updates submit in order while another customer is not blocked.

Verified: targeted pytest `1 passed`; full pytest suite `27 passed`. Implementation history has failing-test and passing-implementation commits.

## Files and areas touched

- `bot/poller.py`: per-Customer update serialization and sender extraction.
- `tests/tdd/`: bug-02 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-02.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
