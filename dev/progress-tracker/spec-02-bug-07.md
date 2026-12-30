# Spec-02 / Bug-07: Poller memory grows indefinitely

[Bug-07](../code-review/spec-02/bug-07.md) · [Spec-02](../specs/spec-02.md)

**Status:** fixed

## What changed

- `UpdatePoller.next_offset()` now prunes completed update states below the acknowledged offset while retaining the highest received update ID and unfinished or later completed updates. (`bot/poller.py`)
- Added the bug-07 scenario covering completed state pruning, high-water mark retention, and preservation of unfinished and later completed updates, and indexed it in the TDD test list. (`tests/tdd/spec02-bug07-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec02-bug07-test01.py` — Completed poller update states are pruned below the acknowledged offset while unfinished and later completed updates remain.

Verified: targeted pytest `2 passed`; full pytest suite `38 passed`. Implementation history has failing-test and passing-implementation commits (`fc4eda8`, `327b8d4`).

## Files and areas touched

- `bot/poller.py`: completed-state pruning in `next_offset()` with high-water mark and unfinished/later update retention.
- `tests/tdd/`: bug-07 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-02-bug-07.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
