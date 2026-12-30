# Spec-07 / Bug-02: Every invitation attempt loads the entire invitation graph

[Bug-02](../code-review/spec-07/bug-02.md) · [Spec-07](../specs/spec-07.md)

**Status:** fixed

## What changed

- `attribute_invitation` previously loaded every `Invitation` row and rebuilt the invitation graph in Python, including when the invited Customer already had attribution. It now returns an existing `Invitation` immediately for an already-attributed Customer. (`referrals/services.py`)
- Cycle detection now uses a single PostgreSQL-compatible recursive CTE that traverses only the proposed inviter's ancestors from `referrals_invitation`, using `UNION` to protect against existing cycles and returning at most one match. (`referrals/services.py`)
- Added the regression verifying that an already-attributed Customer receives their existing attribution with exactly one `referrals_invitation` query, plus its index entry. (`tests/tdd/spec07-bug02-test01.py`, `tests/tdd/index.md`)

## Test evidence

- `tests/tdd/spec07-bug02-test01.py` — Creates an existing attribution and a replacement inviter link, calls `attribute_invitation` for the already-attributed Customer, and asserts the existing attribution is returned with exactly one invitation query.

Targeted pytest passed; the full pytest suite reported `122 passed` with the known pre-existing unrelated failure in `tests/tdd/spec04-ticket08-test05.py`. Vitest/PostgreSQL integration could not run locally because `.venv` and Docker are unavailable. Implementation history includes failing-test commit `58be875` and fix commit `5619fcb`.

## Files and areas touched

- `referrals/services.py`: return existing attribution immediately and traverse proposed inviter ancestors through a single recursive CTE with `UNION` cycle protection.
- `tests/tdd/spec07-bug02-test01.py`, `tests/tdd/index.md`: already-attributed regression and index entry.
- `changelog.md`, `dev/changelog.md`, `dev/progress-tracker/spec-07-bug-02.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
