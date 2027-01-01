# Spec-10 / Bug-01: Stale amendment can overwrite a different revision

[Bug-01](../code-review/spec-10/bug-01.md) · [Spec-10](../specs/spec-10.md)

**Status:** fixed

## What changed

- Revision amendment actions and prompts previously carried only the Order reference and version and resolved the newest Revision of the Order, so a stale amendment for a delivered Revision could overwrite a newer Revision with the same version. Amendment callbacks and prompts now include the exact Revision reference, and `begin_revision_prompt`, `amend_revision` and `submit_revision_prompt` pass that identity through the workflow. `_resolve_revision_for_amend` locks and validates the exact Revision when provided, rejects a non-amendable target with `revision_locked` without modifying later Revisions, and treats ambiguous legacy order-and-version callbacks as conflicts instead of selecting the latest Revision; the Revision identity is also part of the `revision_amend` idempotency input and version-conflict lookup. (`access/views.py`, `orders/services.py`, `revisions/services.py`)
- Added regressions covering a stale amendment action and a prompt bound to a delivered Revision while a newer Revision with the same version exists, verifying both are rejected with `revision_locked` and leave the newer Revision's text, version and version history unchanged. (`tests/tdd/spec10-bug01-test01.py`)

## Test evidence

- `tests/tdd/spec10-bug01-test01.py` — Stale amendment actions and prompts targeting a delivered Revision A are rejected with `revision_locked`, and the newer Revision B at the same version keeps its original text and single `RevisionVersion`.

Targeted run: `python -m pytest -q tests/tdd/spec10-bug01-test01.py tests/tdd/spec10-ticket05-test03.py tests/tdd/spec10-ticket05-test04.py tests/tdd/spec10-ticket05-test05.py` passed (5 tests). Full pytest suite: 206 passed and 4 failed (the three pre-existing `tests/tdd/spec02-ticket06-test07.py` outbox cases and the `tests/tdd/spec04-ticket08-test05.py` Windows cp1252 failure). `python manage.py makemigrations --check --dry-run --settings=openscience.test_settings` found no changes. Implementation history: failing test `cf07bbb`; passing fix `3f31950`.

## Files and areas touched

- `access/views.py`, `orders/services.py`: include the Revision reference in amendment actions and parse legacy callbacks safely.
- `revisions/services.py`: lock and validate the exact Revision across amendment prompts and submissions, and bind idempotency to its reference.
- `tests/tdd/spec10-bug01-test01.py`: stale amendment action and prompt regression coverage.
- `changelog.md`, `dev/progress-tracker/spec-10-bug-01.md`: changelog and bug progress records.

## Follow-ups (later tickets)

- None identified.
