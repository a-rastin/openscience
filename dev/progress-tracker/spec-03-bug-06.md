# Spec-03 / Bug-06: Poor usability of the Manager dashboard

[Bug-06](../code-review/spec-03/bug-06.md) · [Spec-03](../specs/spec-03.md)

**Status:** fixed

## What changed

- Added `__str__()` returning `self.title` to `Degree` and `Offering` so the Manager rate dashboard displays human-readable Degree and Offering titles instead of `Degree object (n)` and `Offering object (n)`. (`catalog/models.py`)
- Added the bug-06 scenario asserting Degree and Offering string labels use their titles, and indexed it in the TDD test list. (`tests/tdd/spec03-bug06-test01.py`, `tests/tdd/index.md`)
- Recorded the fix and verification under the Unreleased changelog sections. (`dev/changelog.md`)

## Test evidence

- `tests/tdd/spec03-bug06-test01.py` — Manager dashboard labels Degree and Offering by their titles rather than default object reprs.

Verified: targeted pytest `1 passed`; full pytest suite `63 passed`. Implementation history has failing-test and passing-implementation commits (`5306a90`, `01bf29c`).

## Files and areas touched

- `catalog/models.py`: add `__str__()` returning `self.title` to `Degree` and `Offering`.
- `tests/tdd/`: bug-06 scenario and index entry.
- `dev/changelog.md`, `dev/progress-tracker/spec-03-bug-06.md`: changelog entry and bug progress record.

## Follow-ups (later tickets)

- None identified.
